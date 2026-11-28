/**
 * ST Agent Bridge · 扩展端
 *
 * 作用：把 SillyTavern 页面变成一个可被外部脚本驱动的对象。
 * 外部（命令行 / 另一个 agent）往本地服务发命令，这里取走执行、回传结果。
 *
 * 只有三件事值得记住：
 *   1. 默认关闭。不勾「启用」时，一条请求都不发。
 *   2. 只连 127.0.0.1。扩展是 ST 用的，不是给公网开的。
 *   3. 所有会改状态的操作（generate / slash / settingsSet / click / evaluate）
 *      都会先记日志再执行，日志在面板里能看见。
 */

import * as ST from '../../../../script.js';
import * as EXT from '../../../extensions.js';
import { PROTOCOL_VERSION, OPS, resultBody, newId, truncate } from './src/protocol.js';

const MODULE = 'st_agent_bridge';
const VERSION = '0.1.0';
const DEFAULT_PORT = 8799;
const DEFAULT_HOST = '127.0.0.1';
const LOG_LIMIT = 120;

const DEFAULTS = {
    enabled: false,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    allowEval: true,
    captureSystem: true,
    showPanel: true,
};

/** 运行期状态，不落盘。 */
const runtime = {
    timer: null,
    abort: null,
    lastSeq: 0,
    lastSystem: '',
    lastSystemAt: 0,
    hookSystem: true,
    log: [],
    polling: false,
    error: '',
    served: 0,
};

function ctx() {
    try {
        return (typeof ST.getContext === 'function' ? ST.getContext() : globalThis.SillyTavern?.getContext?.()) ?? {};
    } catch {
        return {};
    }
}

function extensionSettings() {
    if (!EXT.extension_settings) EXT.extension_settings = {};
    if (!EXT.extension_settings[MODULE]) EXT.extension_settings[MODULE] = {};
    const bag = EXT.extension_settings[MODULE];
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (bag[key] === undefined) bag[key] = value;
    }
    return bag;
}

function settings() {
    return extensionSettings();
}

function save() {
    try {
        EXT.saveSettingsDebounced?.();
    } catch {
        /* ST 没加载完时忽略 */
    }
}

/* ─────────────────────────── 日志 ─────────────────────────── */

function note(line, kind = 'info') {
    const entry = { at: Date.now(), kind, line: String(line).slice(0, 400) };
    runtime.log.push(entry);
    if (runtime.log.length > LOG_LIMIT) runtime.log.splice(0, runtime.log.length - LOG_LIMIT);
    renderLog();
    if (kind === 'error') console.warn(`[sillytavern-agent-bridge] ${entry.line}`);
}

function renderLog() {
    const box = document.getElementById('stb_log');
    if (!box) return;
    const lines = runtime.log.slice(-40).map(entry => {
        const time = new Date(entry.at).toTimeString().slice(0, 8);
        const mark = entry.kind === 'error' ? '!!' : entry.kind === 'cmd' ? '→' : entry.kind === 'result' ? '←' : ' ·';
        return `${time} ${mark} ${entry.line}`;
    });
    box.textContent = lines.join('\n');
    box.scrollTop = box.scrollHeight;
}

function renderStatus(extra) {
    const line = document.getElementById('stb_status');
    if (!line) return;
    const bag = settings();
    if (!bag.enabled) {
        line.textContent = '未启用';
        line.className = 'stb-status stb-off';
        return;
    }
    const where = `${bag.host}:${bag.port}`;
    if (runtime.error) {
        line.textContent = `连接失败 · ${where} · ${runtime.error}`;
        line.className = 'stb-status stb-bad';
    } else if (runtime.polling) {
        line.textContent = `已连接 · ${where} · 已执行 ${runtime.served} 条`;
        line.className = 'stb-status stb-ok';
    } else {
        line.textContent = `连接中 · ${where}`;
        line.className = 'stb-status stb-wait';
    }
    if (extra) line.textContent += ` · ${extra}`;
}

/* ─────────────────────── 命令执行 ─────────────────────── */

function chatTail(n) {
    const chat = ctx().chat ?? [];
    const count = Math.max(1, Math.min(Number(n) || 10, 50));
    return chat.slice(-count).map((message, index) => ({
        index: chat.length - count + index,
        name: message.name ?? '',
        isUser: !!message.is_user,
        isSystem: !!message.is_system,
        sendDate: message.send_date ?? '',
        text: truncate(String(message.mes ?? message.content ?? ''), 1200),
    }));
}

function stateSnapshot() {
    const context = ctx();
    const chat = context.chat ?? [];
    const bag = extensionSettings();
    const systemMarkers = {
        purge: /<st_purge[\s>]/.test(runtime.lastSystem),
        sceneGate: /<st_scene_cond[\s>]/.test(runtime.lastSystem),
        boosted: /<st_purge_boost[\s>]/.test(runtime.lastSystem),
        systemChars: runtime.lastSystem.length,
        capturedAt: runtime.lastSystemAt || null,
    };
    return {
        page: { url: location.href, title: document.title },
        chat: {
            id: context.chatId ?? null,
            characters: context.characters?.length ?? 0,
            messages: chat.length,
            lastMessageAt: chat.at(-1)?.send_date ?? null,
            generating: !!context.generating,
        },
        character: context.characterName ?? context.name2 ?? null,
        characterAvatar: context.characters?.[context.characterId]?.avatar ?? null,
        group: context.groupId ?? null,
        extensionSettings: {
            purge: EXT.extension_settings?.st_purge ?? null,
            sceneGate: EXT.extension_settings?.st_scene_gate ?? null,
            bridge: { ...bag },
        },
        prompt: systemMarkers,
        bridge: { version: VERSION, protocol: PROTOCOL_VERSION, served: runtime.served, lastSeq: runtime.lastSeq },
    };
}

async function evaluate(code) {
    if (!settings().allowEval) throw new Error('evaluate 被设置关掉了（面板里勾「允许执行 JS」）');
    const source = String(code ?? '').trim();
    if (!source) throw new Error('empty code');
    // 允许直接写表达式或语句块；返回值统一 await。
    const runner = new Function(`"use strict"; return (async () => { ${source.includes('return') ? source : `return (${source});`} })();`);
    const value = await Promise.race([
        runner(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('evaluate timeout 15s')), 15000)),
    ]);
    return value;
}

function setExtensionSettings(mod, patch) {
    if (!mod || typeof mod !== 'string') throw new Error('args.mod required');
    const bag = EXT.extension_settings?.[mod];
    if (!bag || typeof bag !== 'object') throw new Error(`no such extension settings: ${mod}`);
    if (!patch || typeof patch !== 'object') throw new Error('args.patch required');
    const applied = {};
    for (const [key, value] of Object.entries(patch)) {
        bag[key] = value;
        applied[key] = value;
    }
    save();
    return { mod, applied };
}

async function runCommand(command) {
    const args = command.args ?? {};
    switch (command.op) {
        case 'ping':
            return { pong: Date.now(), version: VERSION, protocol: PROTOCOL_VERSION };
        case 'state':
            return stateSnapshot();
        case 'promptLast':
            return { text: runtime.lastSystem || null, at: runtime.lastSystemAt || null };
        case 'promptHook':
            runtime.hookSystem = args.on !== false;
            return { hook: runtime.hookSystem };
        case 'chatTail':
            return chatTail(args.n);
        case 'generate': {
            if (typeof ST.Generate !== 'function') throw new Error('ST.Generate 不可用');
            await ST.Generate('normal', {}, false);
            return { generated: true, messages: ctx().chat?.length ?? 0 };
        }
        case 'slash': {
            const text = String(args.text ?? '').trim();
            if (!text) throw new Error('args.text required');
            const runner = ST.executeSlashCommandsWithOptions ?? ST.executeSlashCommands;
            if (typeof runner !== 'function') throw new Error('斜杠命令执行器不可用');
            const result = await runner(text);
            return { text, result: result ?? null };
        }
        case 'click': {
            const selector = String(args.selector ?? '').trim();
            if (!selector) throw new Error('args.selector required');
            const element = document.querySelector(selector);
            if (!element) throw new Error(`no element: ${selector}`);
            element.click();
            return { clicked: selector };
        }
        case 'settingsGet':
            return EXT.extension_settings?.[args.mod ?? MODULE] ?? null;
        case 'settingsSet':
            return setExtensionSettings(args.mod, args.patch);
        case 'evaluate':
            return { value: await evaluate(args.code) };
        default:
            throw new Error(`unhandled op: ${command.op}`);
    }
}

/* ───────────────────────── 通道 ───────────────────────── */

function baseUrl() {
    const bag = settings();
    return `http://${bag.host}:${Number(bag.port) || DEFAULT_PORT}`;
}

async function post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(`${baseUrl()}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        return await response.json().catch(() => ({}));
    } finally {
        clearTimeout(timer);
    }
}

async function handle(command) {
    runtime.served += 1;
    note(`${command.op} ${command.id}`, 'cmd');
    let body;
    try {
        const value = await runCommand(command);
        body = resultBody(command.id, value);
        note(`${command.id} ok`, 'result');
    } catch (error) {
        body = { id: command.id, ok: false, data: { error: error?.message ?? String(error) }, at: Date.now() };
        note(`${command.id} ${body.data.error}`, 'error');
    }
    try {
        await post('/result', body);
    } catch (error) {
        note(`回传失败：${error?.message ?? error}`, 'error');
    }
    renderStatus();
}

async function loop() {
    if (!settings().enabled) return;
    runtime.polling = true;
    renderStatus();
    try {
        const query = new URLSearchParams({ since: String(runtime.lastSeq), wait: '25000' });
        const response = await fetch(`${baseUrl()}/poll?${query}`, { signal: runtime.abort?.signal });
        const payload = await response.json().catch(() => null);
        runtime.error = '';
        if (payload?.cmds?.length) {
            runtime.lastSeq = Number(payload.seq) || runtime.lastSeq;
            for (const command of payload.cmds) {
                if (!settings().enabled) break;
                if (!OPS[command.op]) {
                    note(`不认识的命令 ${command.op}`, 'error');
                    continue;
                }
                await handle(command);
            }
        }
    } catch (error) {
        if (error?.name !== 'AbortError') {
            runtime.error = error?.message ?? String(error);
            renderStatus();
            await new Promise(resolve => setTimeout(resolve, 3000));
        }
    } finally {
        runtime.polling = false;
    }
    renderStatus();
    if (settings().enabled) {
        runtime.timer = setTimeout(loop, 250);
    }
}

function start() {
    stop();
    runtime.abort = new AbortController();
    runtime.error = '';
    loop();
    note('通道已开启');
    renderStatus();
}

function stop() {
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = null;
    runtime.abort?.abort();
    runtime.abort = null;
    runtime.polling = false;
    renderStatus();
}

function restart() {
    stop();
    if (settings().enabled) start();
    else note('通道已关闭');
}

/* ───────────────────────── 面板 ───────────────────────── */

const PANEL_HTML = `
<div class="stb-panel" id="stb_panel">
  <div class="stb-title">Agent Bridge<span class="stb-ver">v${VERSION}</span></div>
  <div class="stb-hint">让脚本取命令、执行、回传结果。默认关闭。服务端地址要跟这个页面网络互通：同机填 127.0.0.1，跨设备填服务端所在机器的内网 IP。</div>
  <label class="stb-row"><input type="checkbox" id="stb_enabled"><span>启用通道</span></label>
  <label class="stb-row"><input type="checkbox" id="stb_allow_eval"><span>允许执行 JS（调试用，能改任何状态）</span></label>
  <label class="stb-row"><span class="stb-label">服务端</span><input type="text" id="stb_host" placeholder="127.0.0.1"></label>
  <label class="stb-row"><span class="stb-label">端口</span><input type="number" id="stb_port" min="1024" max="65535" step="1"></label>
  <div class="stb-status" id="stb_status">未启用</div>
  <div class="stb-actions">
    <button id="stb_start" class="menu_button">重启通道</button>
    <button id="stb_ping" class="menu_button">自检</button>
    <button id="stb_copy" class="menu_button">复制最近系统提示</button>
    <button id="stb_clear" class="menu_button">清空日志</button>
  </div>
  <pre class="stb-log" id="stb_log"></pre>
</div>`;

function syncPanel() {
    const bag = settings();
    const enabled = document.getElementById('stb_enabled');
    const evalBox = document.getElementById('stb_allow_eval');
    const host = document.getElementById('stb_host');
    const port = document.getElementById('stb_port');
    if (enabled) enabled.checked = !!bag.enabled;
    if (evalBox) evalBox.checked = !!bag.allowEval;
    if (host) host.value = String(bag.host ?? DEFAULT_HOST);
    if (port) port.value = String(bag.port);
    renderStatus();
}

function mountPanel() {
    const host = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
    if (!host || document.getElementById('stb_panel')) return;
    const holder = document.createElement('div');
    holder.innerHTML = PANEL_HTML;
    host.append(holder.firstElementChild);
    bindPanel();
    syncPanel();
    renderLog();
}

const debounce = (fn, wait) => {
    let timer = null;
    return (...argv) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...argv), wait);
    };
};

function bindPanel() {
    document.getElementById('stb_enabled')?.addEventListener('change', event => {
        settings().enabled = event.target.checked;
        save();
        restart();
    });
    document.getElementById('stb_allow_eval')?.addEventListener('change', event => {
        settings().allowEval = event.target.checked;
        save();
    });
    document.getElementById('stb_host')?.addEventListener('change', debounce(event => {
        const value = String(event.target.value ?? '').trim();
        settings().host = value || DEFAULT_HOST;
        save();
        restart();
    }, 400));
    document.getElementById('stb_port')?.addEventListener('change', debounce(event => {
        const value = Number(event.target.value);
        settings().port = Number.isFinite(value) ? Math.min(65535, Math.max(1024, Math.floor(value))) : DEFAULT_PORT;
        save();
        restart();
    }, 400));
    document.getElementById('stb_start')?.addEventListener('click', restart);
    document.getElementById('stb_ping')?.addEventListener('click', async () => {
        try {
            const payload = await post('/cmd', { op: 'ping', args: {} });
            note(`自检已排队 ${payload?.accepted?.[0]?.id ?? '?'}`, 'result');
        } catch (error) {
            note(`自检失败：${error?.message ?? error}`, 'error');
        }
    });
    document.getElementById('stb_copy')?.addEventListener('click', async () => {
        const text = runtime.lastSystem || '（还没抓到系统提示）';
        try {
            await navigator.clipboard.writeText(text);
            note('系统提示已复制');
        } catch (error) {
            note(`复制失败：${error?.message ?? error}`, 'error');
        }
    });
    document.getElementById('stb_clear')?.addEventListener('click', () => {
        runtime.log = [];
        renderLog();
    });
}

/* ─────────────────────── 系统提示抓取 ─────────────────────── */

function captureSystem(chat) {
    if (!runtime.hookSystem || !settings().captureSystem) return;
    if (!Array.isArray(chat) || !chat.length) return;
    const first = chat[0];
    const text = typeof first?.content === 'string'
        ? first.content
        : Array.isArray(first?.content)
            ? first.content.map(part => part?.text ?? '').join('\n')
            : '';
    if (!text) return;
    runtime.lastSystem = text;
    runtime.lastSystemAt = Date.now();
}

function onPromptReady(first, second) {
    const payload = first && typeof first === 'object' && !Array.isArray(first) ? first : null;
    if (payload?.chat) return captureSystem(payload.chat);
    if (Array.isArray(first)) return captureSystem(first);
    if (Array.isArray(second)) return captureSystem(second);
}

/* ─────────────────────── 斜杠命令 ─────────────────────── */

function registerCommands() {
    try {
        const parser = ST.SlashCommandParser;
        const SlashCommand = ST.SlashCommand;
        if (!parser || !SlashCommand?.fromProps) return;
        const make = (name, help, handler) => parser.addCommandObject(SlashCommand.fromProps({ name, help, callback: handler }));
        make('stb-on', '打开 Agent Bridge 通道', () => {
            settings().enabled = true;
            save();
            restart();
            syncPanel();
            return 'bridge on';
        });
        make('stb-off', '关闭 Agent Bridge 通道', () => {
            settings().enabled = false;
            save();
            restart();
            syncPanel();
            return 'bridge off';
        });
        make('stb-status', '查看通道状态', () => {
            const bag = settings();
            return `enabled=${bag.enabled} port=${bag.port} served=${runtime.served} err=${runtime.error || '-'}`;
        });
        make('stb-dump', '把最近一次系统提示写到剪贴板', async () => {
            try {
                await navigator.clipboard.writeText(runtime.lastSystem || '');
                return `copied ${runtime.lastSystem.length} chars`;
            } catch (error) {
                return `copy failed: ${error?.message ?? error}`;
            }
        });
    } catch {
        /* 没有斜杠命令框架就只留面板 */
    }
}

/* ─────────────────────── 初始化 ─────────────────────── */

(async function init() {
    extensionSettings();
    const events = EXT.eventSource ?? ST.eventSource;
    const types = EXT.event_types ?? ST.event_types ?? {};
    for (const [name, handler] of [
        [types.CHAT_COMPLETION_PROMPT_READY, onPromptReady],
        [types.GENERATION_STARTED, () => renderStatus('生成中')],
        [types.GENERATION_ENDED, () => renderStatus()],
        [types.CHAT_CHANGED, () => {
            runtime.lastSystem = '';
            runtime.lastSystemAt = 0;
            renderStatus();
        }],
    ]) {
        try {
            if (name && events?.on) events.on(name, handler);
        } catch {
            /* 单个事件挂了不影响其它 */
        }
    }

    registerCommands();
    mountPanel();
    globalThis.stAgentBridge = {
        version: VERSION,
        settings,
        state: stateSnapshot,
        prompt: () => runtime.lastSystem,
        log: () => runtime.log.slice(),
        restart,
        start,
        stop,
        send: async (op, args = {}) => {
            const payload = await post('/cmd', { op, args });
            return payload;
        },
        _runtime: runtime,
        _newId: newId,
    };

    if (settings().enabled) start();
})();
