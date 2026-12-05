#!/usr/bin/env node
/**
 * stctl —— 直接跟 SillyTavern 的 HTTP 接口说话。
 *
 * 不需要装扩展、不需要开页面。它做的是「读和改」：
 *   读：当前角色、聊天记录、两个插件的设置、任意设置字段
 *   改：改设置（含 st_purge / st_scene_gate 的开关与参数）
 *
 * 生成要跑完整条 prompt 管线（角色卡、世界书、插件注入），那一步在浏览器里，
 * 由页面扩展负责；这里只管状态。
 *
 * 用法：
 *   node stctl.mjs status
 *   node stctl.mjs chars
 *   node stctl.mjs chats [avatar]
 *   node stctl.mjs chat [--avatar a.png] [--file f.jsonl] [--tail 10]
 *   node stctl.mjs settings get extension_settings.st_scene_gate
 *   node stctl.mjs ext get st_scene_gate
 *   node stctl.mjs ext set st_scene_gate sticky=1 mode=auto
 *   node stctl.mjs raw POST /api/characters/all '{}'
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    parseSettingsResponse,
    getPath,
    setPath,
    parseKv,
    tailMessages,
    summarizeStatus,
    formatStatus,
} from './src/st-settings.js';

const DEFAULT_BASE = process.env.ST_BASE ?? 'http://127.0.0.1:8000';

function parseArgs(argv) {
    const out = { base: DEFAULT_BASE, json: false, avatar: '', file: '', tail: 10, rest: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--base') out.base = argv[++i];
        else if (arg === '--json') out.json = true;
        else if (arg === '--avatar') out.avatar = argv[++i];
        else if (arg === '--file') out.file = argv[++i];
        else if (arg === '--tail') out.tail = Number(argv[++i]);
        else if (arg === '--help' || arg === '-h') out.help = true;
        else out.rest.push(arg);
    }
    out.base = out.base.replace(/\/+$/, '');
    return out;
}

const AUTH_RAW = (() => {
    const idx = process.argv.indexOf('--auth');
    if (idx > -1 && process.argv[idx + 1]) return process.argv[idx + 1];
    const fromEnv = process.env.ST_AUTH || process.env.ST_BASIC_AUTH;
    if (fromEnv) return fromEnv;
    // 落盘的 basic auth：~/.config/st-agent-bridge/auth（600，内容形如 用户名:密码）
    try {
        const file = join(homedir(), '.config', 'st-agent-bridge', 'auth');
        const raw = readFileSync(file, 'utf8').trim();
        if (raw) return raw;
    } catch {
        // 没有就按无凭据处理
    }
    return '';
})();
const AUTH_HEADER = AUTH_RAW
    ? 'Basic ' + Buffer.from(AUTH_RAW.includes(':') ? AUTH_RAW : AUTH_RAW + ':').toString('base64')
    : '';

const options = parseArgs(process.argv.slice(2));
const base = options.base;

const HELP = `stctl —— 直接操作 SillyTavern 的 HTTP 接口

  node stctl.mjs status                         当前 provider/模型/角色/两个插件状态
  node stctl.mjs chars                          角色列表
  node stctl.mjs chats [avatar]                 某个角色的聊天文件
  node stctl.mjs chat [--avatar a] [--file f] [--tail 10]
                                                读聊天记录
  node stctl.mjs settings get <path>            读设置字段（点路径）
  node stctl.mjs settings set <path> <value>    写设置字段（会落盘）
  node stctl.mjs ext get <mod>                  读扩展设置
  node stctl.mjs ext set <mod> k=v [k=v ...]    改扩展设置
  node stctl.mjs raw <METHOD> <path> [body]     裸调一个接口
  node stctl.mjs snapshot list                  列出设置快照
  node stctl.mjs snapshot make                  立刻做一份快照
  node stctl.mjs snapshot restore <name>        回滚到某个快照

全局：--base http://host:port（默认 ${DEFAULT_BASE}，也可用 ST_BASE 环境变量）、--json`;

let session = { cookie: '' };

function cookieFrom(response) {
    const raw = response.headers.getSetCookie?.() ?? [];
    const first = raw.length ? raw : [response.headers.get('set-cookie') ?? ''];
    const pairs = first
        .map(line => String(line).split(';')[0])
        .filter(pair => pair.includes('='));
    return pairs.join('; ');
}

async function csrf() {
    const csrfHeaders = {};
    if (session.cookie) csrfHeaders.cookie = session.cookie;
    if (AUTH_HEADER) csrfHeaders.authorization = AUTH_HEADER;
    const response = await fetch(`${base}/csrf-token`, { headers: csrfHeaders });
    if (response.status === 401) {
        throw new Error('csrf-token 401：这个 ST 开了 basic auth。用 ST_AUTH=用户名:密码（或 --auth 用户名:密码）重跑；页面通道不受影响。');
    }
    if (!response.ok) throw new Error(`csrf-token ${response.status}`);
    const cookie = cookieFrom(response);
    if (cookie) session.cookie = cookie;
    const payload = await response.json();
    return payload.token;
}

async function api(method, path, body) {
    const token = await csrf();
    const headers = { 'x-csrf-token': token, 'content-type': 'application/json' };
    if (session.cookie) headers.cookie = session.cookie;
    if (AUTH_HEADER) headers.authorization = AUTH_HEADER;
    const response = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        throw new Error(`${method} ${path} 返回的不是 JSON（${response.status}）：${text.slice(0, 200)}`);
    }
    if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${text.slice(0, 300)}`);
    return payload;
}

async function readSettings() {
    return parseSettingsResponse(await api('POST', '/api/settings/get', {}));
}

async function writeSettings(settings) {
    // 关键：ST 的 /api/settings/save 把 `request.body` 整个写成 settings.json，
    // 所以 body 必须就是设置对象本身，不能再包一层 { settings, handle }。
    return api('POST', '/api/settings/save', settings);
}

async function listCharacters() {
    return api('POST', '/api/characters/all', {});
}

function findCharacter(characters, avatar) {
    if (!avatar) return characters.find(character => character.chat) ?? characters[0] ?? null;
    return characters.find(character => character.avatar === avatar) ?? null;
}

function out(value) {
    if (options.json || typeof value === 'object') console.log(JSON.stringify(value, null, 2));
    else console.log(value);
}

async function main() {
    const [command, sub, ...rest] = options.rest;

    if (options.help || !command) {
        console.log(HELP);
        return 0;
    }

    switch (command) {
        case 'status': {
            const [settings, characters] = await Promise.all([readSettings(), listCharacters()]);
            const summary = summarizeStatus(settings, characters);
            if (options.json) out(summary);
            else console.log(formatStatus(summary));
            return 0;
        }

        case 'chars': {
            const characters = await listCharacters();
            const rows = characters.map(character => ({
                avatar: character.avatar,
                name: character.name,
                chat: character.chat || null,
                tags: character.tags ?? [],
            }));
            if (options.json) out(rows);
            else for (const row of rows) console.log(`${row.avatar.padEnd(28)} ${row.name}${row.chat ? `  ⤷ ${row.chat}` : ''}`);
            return 0;
        }

        case 'chats': {
            const characters = await listCharacters();
            const character = findCharacter(characters, sub || options.avatar);
            if (!character) throw new Error('找不到角色，先 node stctl.mjs chars');
            const files = await api('POST', '/api/characters/chats', { avatar_url: character.avatar });
            if (options.json) out(files);
            else for (const file of files) console.log(typeof file === 'string' ? file : JSON.stringify(file));
            return 0;
        }

        case 'chat': {
            const characters = await listCharacters();
            const character = findCharacter(characters, options.avatar);
            if (!character) throw new Error('找不到角色');
            const file = options.file || character.chat;
            if (!file) throw new Error(`${character.name} 没有聊天记录，先跟它说一句话`);
            const chat = await api('POST', '/api/chats/get', {
                avatar_url: character.avatar,
                file_name: file.replace(/\.jsonl$/, ''),
                ch_name: character.name,
            });
            const messages = tailMessages(chat, options.tail);
            if (options.json) {
                out({ character: character.name, file, count: chat.length, messages });
            } else {
                console.log(`${character.name} · ${file} · ${chat.length} 条`);
                for (const message of messages) {
                    console.log(`\n[${message.role}] ${message.name} ${message.at}`);
                    console.log(message.text);
                }
            }
            return 0;
        }

        case 'settings': {
            const settings = await readSettings();
            if (sub === 'get') {
                const value = getPath(settings, rest[0]);
                out(value === undefined ? null : value);
                return value === undefined ? 1 : 0;
            }
            if (sub === 'set') {
                const path = rest[0];
                const value = parseKv([`x=${rest.slice(1).join(' ')}`]).x;
                const next = setPath(settings, path, value);
                await writeSettings(next);
                console.log(`已写入 ${path} = ${JSON.stringify(value)}`);
                return 0;
            }
            out(settings);
            return 0;
        }

        case 'ext': {
            const settings = await readSettings();
            const mod = rest[0];
            if (!mod) throw new Error('需要扩展名，例如 st_scene_gate');
            if (sub === 'get') {
                out(getPath(settings, `extension_settings.${mod}`) ?? null);
                return 0;
            }
            if (sub === 'set') {
                const patch = parseKv(rest.slice(1));
                if (!Object.keys(patch).length) throw new Error('至少给一个 k=v');
                const next = setPath(settings, `extension_settings.${mod}`, {
                    ...(getPath(settings, `extension_settings.${mod}`) ?? {}),
                    ...patch,
                });
                await writeSettings(next);
                console.log(`已写入 ${mod}: ${JSON.stringify(patch)}`);
                return 0;
            }
            throw new Error(`不认识的子命令 ext ${sub}`);
        }

        case 'snapshot': {
            if (sub === 'list') {
                out(await api('POST', '/api/settings/get-snapshots', {}));
                return 0;
            }
            if (sub === 'make') {
                await api('POST', '/api/settings/make-snapshot', {});
                console.log('快照已创建');
                return 0;
            }
            if (sub === 'restore') {
                const name = rest[0];
                if (!name) throw new Error('需要快照文件名，先 node stctl.mjs snapshot list');
                await api('POST', '/api/settings/restore-snapshot', { name });
                console.log(`已恢复 ${name}`);
                return 0;
            }
            throw new Error(`不认识的子命令 snapshot ${sub}`);
        }

        case 'raw': {
            const method = (sub ?? 'GET').toUpperCase();
            const path = rest[0] ?? '/';
            let body;
            if (rest[1]) {
                try {
                    body = JSON.parse(rest[1]);
                } catch (error) {
                    throw new Error(`body 不是合法 JSON：${error.message}`);
                }
            }
            const payload = method === 'GET' ? await api('GET', path) : await api(method, path, body ?? {});
            out(payload);
            return 0;
        }

        default:
            console.error(`不认识的命令：${command}\n`);
            console.log(HELP);
            return 2;
    }
}

main().then(code => process.exit(code)).catch(error => {
    console.error(`失败：${error?.message ?? error}`);
    process.exit(1);
});
