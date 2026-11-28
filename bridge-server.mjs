#!/usr/bin/env node
/**
 * ST Agent Bridge 的本地端：命令队列 + 结果回收 + 事件流。
 *
 * 只绑 127.0.0.1，只做三件事：
 *   1. 收命令（POST /cmd），排队；
 *   2. 让页面里的扩展来取（GET /poll），取走的进历史；
 *   3. 收回结果（POST /result），落内存 + 可选落盘。
 *
 * 用法：
 *   node bridge-server.mjs --port 8799 --log ./bridge.log
 */

import { createServer } from 'node:http';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { normalizeCommand, envelope, newId, truncate } from './src/protocol.js';

function parseArgs(argv) {
    const out = { host: '127.0.0.1', port: 8799, log: '', quiet: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = argv[i + 1];
        if (arg === '--host' && next) { out.host = next; i++; }
        else if (arg === '--port' && next) { out.port = Number(next); i++; }
        else if (arg === '--log' && next) { out.log = next; i++; }
        else if (arg === '--quiet') out.quiet = true;
        else if (arg === '--help' || arg === '-h') { out.help = true; }
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
    console.log('node bridge-server.mjs [--host 127.0.0.1] [--port 8799] [--log path] [--quiet]');
    console.log('跨设备时用 --host 0.0.0.0，并确认面板里的服务端地址填的是这台机器的内网 IP。');
    process.exit(0);
}

const MAX_QUEUE = 200;
const MAX_RESULTS = 500;

/** 待取命令、已完成结果、序号。 */
const state = {
    seq: 0,
    queue: [],
    inflight: new Map(),
    results: [],
};

const logPath = args.log ? resolve(args.log) : '';
if (logPath) await mkdir(dirname(logPath), { recursive: true }).catch(() => {});

function stamp() {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function say(line) {
    if (args.quiet) return;
    console.log(`[${stamp()}] ${line}`);
}

async function persist(record) {
    if (!logPath) return;
    await appendFile(logPath, `${JSON.stringify(record)}\n`).catch(() => {});
}

function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'cache-control': 'no-store',
    });
    res.end(text);
}

async function readBody(req, limit = 1 << 20) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('body too large');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function enqueue(op, cmdArgs = {}) {
    if (state.queue.length >= MAX_QUEUE) throw new Error('queue full');
    const seq = ++state.seq;
    const item = { seq, id: newId(), op, args: cmdArgs, at: Date.now() };
    state.queue.push(item);
    return item;
}

const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'OPTIONS') return json(res, 204, {});

    try {
        if (req.method === 'GET' && url.pathname === '/health') {
            return json(res, 200, {
                ok: true,
                seq: state.seq,
                queued: state.queue.length,
                waiting: state.inflight.size,
                results: state.results.length,
            });
        }

        // 我这边下发命令
        if (req.method === 'POST' && url.pathname === '/cmd') {
            const body = await readBody(req);
            const raw = Array.isArray(body) ? body : [body];
            const accepted = [];
            const rejected = [];
            for (const item of raw) {
                const normalized = normalizeCommand(item);
                if (normalized.error) { rejected.push(normalized.error); continue; }
                const { op, args: cmdArgs } = normalized.command;
                accepted.push(enqueue(op, cmdArgs));
            }
            for (const item of accepted) {
                say(`→ ${item.op} ${item.id} ${JSON.stringify(item.args).slice(0, 160)}`);
                await persist({ dir: 'cmd', ...item });
            }
            return json(res, accepted.length ? 200 : 400, {
                accepted: accepted.map(item => ({ id: item.id, seq: item.seq, op: item.op })),
                rejected,
            });
        }

        // 扩展拉命令；long-poll：最多等 waitMs
        if (req.method === 'GET' && url.pathname === '/poll') {
            const since = Number(url.searchParams.get('since') ?? 0) || 0;
            const waitMs = Math.min(Number(url.searchParams.get('wait') ?? 25000) || 0, 30000);
            const deadline = Date.now() + waitMs;

            const take = () => {
                const fresh = state.queue.filter(item => item.seq > since);
                if (!fresh.length) return null;
                state.queue = state.queue.filter(item => item.seq > since);
                for (const item of fresh) state.inflight.set(item.id, item);
                return fresh;
            };

            let batch = take();
            while (!batch && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 150));
                batch = take();
            }
            if (!batch) return json(res, 200, { seq: state.seq, cmds: [] });
            return json(res, 200, {
                seq: batch[batch.length - 1].seq,
                cmds: batch.map(item => ({ id: item.id, op: item.op, args: item.args })),
            });
        }

        // 扩展回传结果
        if (req.method === 'POST' && url.pathname === '/result') {
            const body = await readBody(req);
            const record = envelope(body?.id ?? 'unknown', body?.ok !== false, body?.data ?? null);
            state.inflight.delete(record.id);
            state.results.push(record);
            if (state.results.length > MAX_RESULTS) state.results.splice(0, state.results.length - MAX_RESULTS);
            const text = JSON.stringify(record.data);
            say(`← ${record.id} ${record.ok ? 'ok' : 'ERR'} ${truncate(text, 300)}`);
            await persist({ dir: 'result', ...record });
            return json(res, 200, { stored: true });
        }

        if (req.method === 'GET' && url.pathname === '/results') {
            const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 200);
            return json(res, 200, { results: state.results.slice(-limit) });
        }

        // 命令行偷懒入口：GET /run?op=state&args={}
        if (req.method === 'GET' && url.pathname === '/run') {
            const normalized = normalizeCommand({
                op: url.searchParams.get('op') ?? '',
                args: url.searchParams.get('args') ? JSON.parse(url.searchParams.get('args')) : {},
            });
            if (normalized.error) return json(res, 400, { error: normalized.error });
            const item = enqueue(normalized.command.op, normalized.command.args);
            say(`→ ${item.op} ${item.id} (via /run)`);
            return json(res, 200, { queued: item.id, seq: item.seq });
        }

        return json(res, 404, { error: 'not found' });
    } catch (error) {
        return json(res, 500, { error: error?.message ?? String(error) });
    }
});

server.listen(args.port, args.host, () => {
    say(`bridge listening on http://${args.host}:${args.port}`);
    if (args.host !== '127.0.0.1' && args.host !== 'localhost') {
        say(`注意：已绑 ${args.host}，同一个网络里的人都能连这个端口。只在你信任的网络上这么开。`);
    }
    say('把 ST 页面开着、扩展里的「启用」勾上，命令会被取走。');
    if (logPath) say(`事件写入 ${logPath}`);
});

process.on('SIGINT', () => {
    server.close(() => process.exit(0));
});
