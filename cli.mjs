#!/usr/bin/env node
/**
 * 命令行入口：发一条命令，等结果，打印 JSON。
 *
 *   node cli.mjs state
 *   node cli.mjs chatTail '{"n":5}'
 *   node cli.mjs promptLast
 *   node cli.mjs evaluate '{"code":"ctx().chat.length"}'
 *   node cli.mjs --watch            # 只等，把结果一条条打出来
 *
 * 服务端没起、页面没开时会在超时后退出并给出原因，不会挂着不动。
 */

import { normalizeCommand, safeJson } from './src/protocol.js';

function parse(argv) {
    const out = { port: 8799, timeout: 20000, watch: false, op: '', args: {} };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--port') { out.port = Number(argv[++i]); }
        else if (arg === '--timeout') { out.timeout = Number(argv[++i]); }
        else if (arg === '--watch') { out.watch = true; }
        else if (arg === '--help' || arg === '-h') { out.help = true; }
        else rest.push(arg);
    }
    out.op = rest[0] ?? '';
    if (rest[1]) {
        try {
            out.args = JSON.parse(rest[1]);
        } catch (error) {
            out.help = true;
            out.error = `args 不是合法 JSON：${error.message}`;
        }
    }
    return out;
}

const options = parse(process.argv.slice(2));
const base = `http://127.0.0.1:${options.port}`;

if (options.help || !options.op) {
    if (options.error) console.error(options.error);
    console.log(`用法：node cli.mjs <op> [json] [--port 8799] [--timeout 20000]
      node cli.mjs --watch

op：state | promptLast | promptHook | chatTail | generate | slash | click | settingsGet | settingsSet | evaluate | ping`);
    process.exit(options.op ? 1 : 0);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(path, init) {
    const response = await fetch(`${base}${path}`, init);
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`${path} ${response.status} ${text.slice(0, 200)}`);
    }
    return response.json();
}

async function watch() {
    let seen = 0;
    const started = Date.now();
    while (Date.now() - started < options.timeout * 60) {
        const payload = await request(`/results?limit=200`).catch(error => ({ error: error.message }));
        if (payload.error) {
            console.error(payload.error);
            return 1;
        }
        const fresh = payload.results.slice(seen);
        for (const item of fresh) {
            console.log(JSON.stringify(item));
            seen++;
        }
        if (!fresh.length) await sleep(400);
    }
    return 0;
}

async function callOnce() {
    const normalized = normalizeCommand({ op: options.op, args: options.args });
    if (normalized.error) {
        console.error(normalized.error);
        return 2;
    }
    const before = (await request('/results?limit=200').catch(() => ({ results: [] }))).results.length;

    const queued = await request('/cmd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(normalized.command),
    });
    if (!queued.accepted?.length) {
        console.error(`命令被拒：${JSON.stringify(queued.rejected)}`);
        return 2;
    }
    const id = queued.accepted[0].id;
    const deadline = Date.now() + options.timeout;

    while (Date.now() < deadline) {
        const payload = await request('/results?limit=200');
        const hit = payload.results.find(item => item.id === id);
        if (hit) {
            console.log(JSON.stringify(safeJson(hit.data), null, 2));
            return hit.ok ? 0 : 1;
        }
        if (!payload.results.length && before === 0) {
            // 还没有任何结果：先看服务端队列有没有卡住
        }
        await sleep(300);
    }

    console.error(`超时 ${options.timeout}ms：命令已入队（${id}），但页面没来取或没回传。
检查：ST 页面开着、扩展「启用」勾上、端口一致。`);
    return 3;
}

const code = options.watch ? await watch() : await callOnce();
process.exit(code);
