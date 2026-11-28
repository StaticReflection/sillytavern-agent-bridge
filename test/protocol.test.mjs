import test from 'node:test';
import assert from 'node:assert/strict';

import {
    OPS,
    OP_NAMES,
    PROTOCOL_VERSION,
    MAX_PAYLOAD,
    normalizeCommand,
    envelope,
    truncate,
    safeJson,
    resultBody,
    newId,
} from '../src/protocol.js';

test('命令表里都是认识的名字', () => {
    assert.ok(OP_NAMES.includes('state'));
    assert.ok(OP_NAMES.includes('evaluate'));
    assert.equal(OP_NAMES.length, Object.keys(OPS).length);
});

test('合法命令被规整成 { id, op, args }', () => {
    const { command } = normalizeCommand({ id: 'abc123', op: 'state', args: { x: 1 } });
    assert.equal(command.id, 'abc123');
    assert.equal(command.op, 'state');
    assert.deepEqual(command.args, { x: 1 });
});

test('op 大小写不敏感', () => {
    const { command } = normalizeCommand({ op: 'PromptLast' });
    assert.equal(command.op, 'promptLast');
});

test('不认识的 op 被拒，且错误信息带原文', () => {
    const result = normalizeCommand({ op: 'rm-rf' });
    assert.match(result.error, /unknown op: rm-rf/);
});

test('非对象输入被拒', () => {
    for (const bad of [null, undefined, 42, 'state', []]) {
        assert.ok(normalizeCommand(bad).error);
    }
});

test('非法 id 丢掉但命令仍然成立', () => {
    const { command } = normalizeCommand({ id: 'x'.repeat(100), op: 'ping' });
    assert.notEqual(command.id, 'x'.repeat(100));
    assert.match(command.id, /^[0-9a-f]{16}$/);
});

test('args 不是对象时回落成空对象', () => {
    for (const bad of [null, 7, 'text', [1, 2]]) {
        const { command } = normalizeCommand({ op: 'ping', args: bad });
        assert.deepEqual(command.args, {});
    }
});

test('envelope 形状固定', () => {
    const item = envelope('id1', true, { ok: 1 });
    assert.equal(item.id, 'id1');
    assert.equal(item.ok, true);
    assert.equal(item.protocol, PROTOCOL_VERSION);
    assert.ok(Number.isFinite(item.at));
});

test('失败外壳把错误塞进 data.error', () => {
    const item = envelope('id2', false, 'boom');
    assert.equal(item.ok, false);
    assert.equal(item.data.error, 'boom');
});

test('truncate 保留首尾并标注省略量', () => {
    const text = 'a'.repeat(5000);
    const out = truncate(text, 1000);
    assert.ok(out.length < 1200);
    assert.match(out, /truncated 4\d{3} chars/);
    assert.ok(out.startsWith('a'));
    assert.ok(out.endsWith('a'));
});

test('truncate 短文本原样返回', () => {
    assert.equal(truncate('hello', 100), 'hello');
});

test('safeJson 处理循环引用', () => {
    const root = { name: 'root' };
    root.self = root;
    const out = safeJson(root);
    assert.equal(out.name, 'root');
    assert.equal(out.self, '[circular]');
});

test('safeJson 处理函数、日期与错误', () => {
    const fn = function named() {};
    const out = safeJson({ fn, when: new Date(0), err: new Error('nope') });
    assert.match(out.fn, /\[function named\]/);
    assert.equal(out.when, '1970-01-01T00:00:00.000Z');
    assert.equal(out.err.message, 'nope');
});

test('safeJson 压缩深层嵌套', () => {
    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    const out = safeJson(deep, { depth: 2 });
    assert.equal(out.a.b, '[object c]');
});

test('safeJson 长字符串被截断', () => {
    const out = safeJson({ text: 'z'.repeat(5000) });
    assert.ok(out.text.length <= 2000);
    assert.match(out.text, /truncated/);
});

test('resultBody 成功路径带数据', () => {
    const body = resultBody('id3', { hits: 2 });
    assert.equal(body.ok, true);
    assert.deepEqual(body.data, { hits: 2 });
});

test('resultBody 遇到不可序列化内容也不抛', () => {
    const hostile = { get boom() { throw new Error('getter exploded'); } };
    const body = resultBody('id4', hostile);
    assert.equal(typeof body, 'object');
    assert.equal(body.id, 'id4');
});

test('newId 是 16 位十六进制且不重复', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newId()));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, /^[0-9a-f]{16}$/);
});

test('MAX_PAYLOAD 是个可用的截断阈值', () => {
    assert.ok(MAX_PAYLOAD >= 4000);
});
