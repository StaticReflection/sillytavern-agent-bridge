import test from 'node:test';
import assert from 'node:assert/strict';

import {
    parseSettingsResponse,
    stringifySettings,
    getPath,
    setPath,
    coerceValue,
    parseKv,
    tailMessages,
    summarizeStatus,
    formatStatus,
} from '../src/st-settings.js';

test('parseSettingsResponse 拆开被字符串化的设置', () => {
    const settings = parseSettingsResponse({ settings: '{"a":1,"b":{"c":2}}' });
    assert.deepEqual(settings, { a: 1, b: { c: 2 } });
});

test('parseSettingsResponse 也接受已经是对象的载荷', () => {
    assert.deepEqual(parseSettingsResponse({ settings: { a: 1 } }), { a: 1 });
    assert.deepEqual(parseSettingsResponse({ a: 1 }), { a: 1 });
});

test('parseSettingsResponse 对垃圾输入报错', () => {
    assert.throws(() => parseSettingsResponse(null));
    assert.throws(() => parseSettingsResponse({ settings: '"text"' }));
});

test('stringifySettings 输出 ST 认的四空格缩进字符串', () => {
    const text = stringifySettings({ a: 1 });
    assert.equal(text, '{\n    "a": 1\n}');
    assert.throws(() => stringifySettings(null));
});

test('getPath 走点路径，坏路径返回 undefined', () => {
    const root = { a: { b: { c: 42 } } };
    assert.equal(getPath(root, 'a.b.c'), 42);
    assert.equal(getPath(root, 'a.b.missing'), undefined);
    assert.equal(getPath(root, 'a.missing.c'), undefined);
    assert.equal(getPath(root, ''), root);
    assert.equal(getPath(null, 'a'), undefined);
});

test('setPath 不改原对象', () => {
    const root = { a: { b: 1 }, keep: true };
    const next = setPath(root, 'a.b', 2);
    assert.equal(next.a.b, 2);
    assert.equal(root.a.b, 1);
    assert.equal(next.keep, true);
    assert.notEqual(next.a, root.a);
});

test('setPath 自动补中间层', () => {
    const next = setPath({}, 'x.y.z', 3);
    assert.deepEqual(next, { x: { y: { z: 3 } } });
});

test('setPath 空路径报错', () => {
    assert.throws(() => setPath({}, '', 1));
});

test('coerceValue 认布尔、数字、null、JSON 与裸字符串', () => {
    assert.equal(coerceValue('true'), true);
    assert.equal(coerceValue('FALSE'), false);
    assert.equal(coerceValue('null'), null);
    assert.equal(coerceValue('3'), 3);
    assert.equal(coerceValue('-1.5'), -1.5);
    assert.deepEqual(coerceValue('{"a":1}'), { a: 1 });
    assert.deepEqual(coerceValue('[1,2]'), [1, 2]);
    assert.equal(coerceValue('auto'), 'auto');
    assert.equal(coerceValue(''), '');
});

test('coerceValue 带引号的字符串按原样取内容', () => {
    assert.equal(coerceValue('"拔剑|追击"'), '拔剑|追击');
    assert.equal(coerceValue("'1'"), '1');
});

test('coerceValue 坏 JSON 退回字符串', () => {
    assert.equal(coerceValue('{oops}'), '{oops}');
});

test('parseKv 把多组 k=v 拆成对象', () => {
    assert.deepEqual(parseKv(['sticky=1', 'mode=auto', 'enabled=true']), { sticky: 1, mode: 'auto', enabled: true });
});

test('parseKv 兼容值里带等号', () => {
    assert.deepEqual(parseKv(['triggers=拔剑|枪响==x']), { triggers: '拔剑|枪响==x' });
});

test('parseKv 对没有等号的输入报错', () => {
    assert.throws(() => parseKv(['oops']));
});

test('tailMessages 取尾巴并归一化角色', () => {
    const chat = [
        { name: 'A', is_user: true, mes: 'hi' },
        { name: 'B', is_system: true, mes: 'sys' },
        { name: 'C', mes: 'yo' },
    ];
    const tail = tailMessages(chat, 2);
    assert.equal(tail.length, 2);
    assert.equal(tail[0].role, 'system');
    assert.equal(tail[1].role, 'assistant');
    assert.equal(tail[1].text, 'yo');
});

test('tailMessages 数量上限与兜底', () => {
    const chat = Array.from({ length: 300 }, (_, i) => ({ name: 'x', mes: `m${i}` }));
    assert.equal(tailMessages(chat, 999).length, 200);
    assert.deepEqual(tailMessages(chat, 0), [], '0 条就是 0 条');
    assert.deepEqual(tailMessages(null), []);
});

test('summarizeStatus 挑出决定行为的字段', () => {
    const settings = {
        main_api: 'openai',
        user_avatar: 'user-default.png',
        active_character: 'Seraphina.png',
        max_context: 128000,
        amount_gen: 512,
        oai_settings: { chat_completion_source: 'deepseek', deepseek_model: 'deepseek-flash' },
        extension_settings: {
            st_purge: { enabled: true, strength: 'standard', mode: 'system', guardEnabled: true, boostEnabled: true, retryEnabled: false, depth: 1, systemPosition: 'append' },
            st_scene_gate: { enabled: true, mode: 'auto', judgeEnabled: false, window: 3, sticky: 2, triggers: '# 注释\n拔剑|追击\n雨' },
        },
    };
    const summary = summarizeStatus(settings, [{}, {}]);
    assert.equal(summary.provider, 'deepseek');
    assert.equal(summary.model, 'deepseek-flash');
    assert.equal(summary.characterCount, 2);
    assert.equal(summary.purge.guard, true);
    assert.equal(summary.sceneGate.triggers, 2, '注释行不算触发词');
});

test('summarizeStatus 在没有插件时不炸', () => {
    const summary = summarizeStatus({ oai_settings: {} }, []);
    assert.equal(summary.purge, null);
    assert.equal(summary.sceneGate, null);
    assert.equal(summary.model, '');
});

test('formatStatus 每行都有标签', () => {
    const text = formatStatus(summarizeStatus({ oai_settings: { chat_completion_source: 'x' } }, []));
    const lines = text.split('\n');
    assert.ok(lines.length >= 5);
    assert.ok(lines.every(line => line.trim().length > 0));
    assert.match(text, /purge\s+未安装/);
});

test('formatStatus 展示 purge 与 gate 的关键开关', () => {
    const text = formatStatus(summarizeStatus({
        oai_settings: { chat_completion_source: 'deepseek', deepseek_model: 'm' },
        extension_settings: {
            st_purge: { enabled: true, strength: 'max', mode: 'both', guardEnabled: false, boostEnabled: true, retryEnabled: false, depth: 1 },
            st_scene_gate: { enabled: false, mode: 'never', judgeEnabled: true, window: 2, sticky: 0, triggers: '' },
        },
    }, []));
    assert.match(text, /max · both/);
    assert.match(text, /guard:off/);
    assert.match(text, /never/);
});
