/**
 * 命令协议：纯逻辑，不碰 DOM、不碰 fetch，可在 node 里直接测。
 * 服务端与扩展共用同一份规则，避免两边各写一套校验。
 */

export const PROTOCOL_VERSION = 1;

/** 认识的命令。加命令时两边同时改这里即可，不用改校验代码。 */
export const OPS = Object.freeze({
    ping: '连通性检查',
    state: '当前对话 / 角色 / 两个插件设置 / 最后一次系统提示',
    promptLast: '最后一次真正发给模型的系统提示全文',
    promptHook: '开关系统提示抓取',
    chatTail: '最近 n 条消息',
    generate: '触发一次生成',
    slash: '跑一条斜杠命令',
    click: '按选择器点击页面元素',
    settingsGet: '读扩展设置',
    settingsSet: '改扩展设置（浅合并）',
    evaluate: '在页面里执行 JS（调试用）',
});

export const OP_NAMES = Object.freeze(Object.keys(OPS));

/** 每条结果最多带多少字符，防止一次 dump 把通道塞满。 */
export const MAX_PAYLOAD = 12000;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 校验一条进站命令。返回规整后的命令，或 { error }。
 * 不抛异常：服务端要能把坏命令原样拒掉。
 */
export function normalizeCommand(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: 'command must be an object' };
    }
    const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
    const op = typeof raw.op === 'string' ? OP_NAMES.find(name => name.toLowerCase() === raw.op.toLowerCase()) : null;
    if (!op) return { error: `unknown op: ${String(raw.op).slice(0, 40)}` };
    const args = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? raw.args : {};
    return { command: { id: id ?? newId(), op, args } };
}

/** 单条结果外壳。ok=false 时 data 位置放 error。 */
export function envelope(id, ok, data) {
    const payload = ok ? data : { error: String(data) };
    return { id, ok, data: payload, at: Date.now(), protocol: PROTOCOL_VERSION };
}

/** 截断长字符串，保留开头与结尾，中间标注省略了多少。 */
export function truncate(text, max = MAX_PAYLOAD) {
    const str = typeof text === 'string' ? text : String(text ?? '');
    if (str.length <= max) return str;
    const keep = Math.max(0, max - 80);
    const head = Math.floor(keep * 0.7);
    const tail = keep - head;
    return `${str.slice(0, head)}\n\n… [truncated ${str.length - keep} chars] …\n\n${str.slice(str.length - tail)}`;
}

/**
 * 把任意值变成可进 JSON 的结构：循环引用、函数、超深嵌套、超长字符串都收干净。
 */
export function safeJson(value, { depth = 6, max = MAX_PAYLOAD } = {}) {
    const seen = new Set();

    const walk = (node, level) => {
        if (node === null || node === undefined) return node ?? null;
        const type = typeof node;
        if (type === 'string') return node.length > 2000 ? truncate(node, 2000) : node;
        if (type === 'number' || type === 'boolean') return node;
        if (type === 'bigint') return `${node}n`;
        if (type === 'function') return `[function ${node.name || 'anonymous'}]`;
        if (type === 'symbol') return String(node);
        if (node instanceof Date) return node.toISOString();
        if (node instanceof Error) return { name: node.name, message: node.message, stack: truncate(node.stack ?? '', 1200) };
        if (type === 'object') {
            if (seen.has(node)) return '[circular]';
            seen.add(node);
            if (level >= depth) {
                if (Array.isArray(node)) return `[array ${node.length}]`;
                const keys = Object.keys(node).slice(0, 6).join(',');
                return `[object ${keys}]`;
            }
            if (Array.isArray(node)) {
                const out = node.slice(0, 40).map(item => walk(item, level + 1));
                if (node.length > 40) out.push(`… +${node.length - 40} more`);
                return out;
            }
            const out = {};
            for (const key of Object.keys(node).slice(0, 60)) {
                try {
                    out[key] = walk(node[key], level + 1);
                } catch (error) {
                    out[key] = `[throws: ${error?.message ?? error}]`;
                }
            }
            return out;
        }
        return String(node);
    };

    const walked = walk(value, 0);
    const text = JSON.stringify(walked);
    return text && text.length > max ? truncate(text, max) : walked;
}

/** 生成一个短 id（浏览器与 node 都能用）。 */
export function newId() {
    const bytes = new Uint8Array(8);
    const cryptoObj = globalThis.crypto;
    if (cryptoObj?.getRandomValues) {
        cryptoObj.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** 扩展向服务端上报结果前的最后一次整形（大对象压平、错误转文本）。 */
export function resultBody(id, value) {
    try {
        return envelope(id, true, safeJson(value));
    } catch (error) {
        return envelope(id, false, error?.message ?? error);
    }
}
