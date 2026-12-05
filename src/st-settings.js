/**
 * 纯逻辑：SillyTavern 设置的读取/改写、命令行参数解析、状态摘要。
 * 不碰 fetch，不碰 fs —— 可以在 node 里直接测。
 */

/** ST 的 `/api/settings/get` 返回 { settings: "<JSON 字符串>" }，两层都要拆。 */
export function parseSettingsResponse(payload) {
    const inner = payload?.settings ?? payload;
    const parsed = typeof inner === 'string' ? JSON.parse(inner) : inner;
    if (!parsed || typeof parsed !== 'object') throw new Error('settings payload 不是对象');
    return parsed;
}

/** 保存时再包回去，ST 只认字符串。 */
export function stringifySettings(settings) {
    if (!settings || typeof settings !== 'object') throw new Error('settings 必须是对象');
    return JSON.stringify(settings, null, 4);
}

/** 点路径取值：`extension_settings.st_scene_gate.sticky`。 */
export function getPath(root, path) {
    if (!path) return root;
    let node = root;
    for (const key of String(path).split('.')) {
        if (node === null || node === undefined || typeof node !== 'object') return undefined;
        node = node[key];
    }
    return node;
}

/** 点路径写值；中间缺失的对象自动建。返回新的根对象（浅拷贝链）。 */
export function setPath(root, path, value) {
    const keys = String(path).split('.').filter(Boolean);
    if (!keys.length) throw new Error('path 不能为空');
    const clone = Array.isArray(root) ? root.slice() : { ...(root ?? {}) };
    let node = clone;
    for (const key of keys.slice(0, -1)) {
        const next = node[key];
        node[key] = next && typeof next === 'object' ? (Array.isArray(next) ? next.slice() : { ...next }) : {};
        node = node[key];
    }
    node[keys.at(-1)] = value;
    return clone;
}

/**
 * 命令行值 -> 真实类型。
 * `true` / `1` / `{"a":1}` / `[1,2]` / 裸字符串；带引号的按原样去掉引号。
 */
export function coerceValue(raw) {
    const text = String(raw ?? '').trim();
    if (text === '') return '';
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    if (/^null$/i.test(text)) return null;
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
    if (/^["'].*["']$/s.test(text) && text.length >= 2) return text.slice(1, -1);
    if (/^[[{]/.test(text)) {
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }
    return text;
}

/** `sticky=1 mode=auto name=张三` -> { sticky: 1, mode: 'auto', name: '张三' } */
export function parseKv(pairs) {
    const out = {};
    for (const pair of pairs ?? []) {
        const index = String(pair).indexOf('=');
        if (index < 1) throw new Error(`不是 key=value：${pair}`);
        out[String(pair).slice(0, index)] = coerceValue(String(pair).slice(index + 1));
    }
    return out;
}

/** 从消息数组里取尾巴，顺带把字段压成可读形状。 */
export function tailMessages(chat, count = 10) {
    if (!Array.isArray(chat)) return [];
    const raw = Number(count);
    if (raw === 0) return [];
    const n = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 200) : 10;
    return chat.slice(-n).map(message => ({
        name: message?.name ?? '',
        role: message?.is_user ? 'user' : message?.is_system ? 'system' : 'assistant',
        at: message?.send_date ?? '',
        text: String(message?.mes ?? message?.content ?? ''),
    }));
}

/** 状态摘要：只挑面板上看不见、但决定行为的那几个字段。 */
export function summarizeStatus(settings, characters = []) {
    const ext = settings?.extension_settings ?? {};
    const purge = ext.st_purge ?? null;
    const gate = ext.st_scene_gate ?? null;
    const oai = settings?.oai_settings ?? {};
    const source = oai.chat_completion_source ?? 'unknown';
    const model = oai[`${source}_model`] ?? oai.openai_model ?? '';
    return {
        api: settings?.main_api ?? '',
        provider: source,
        model,
        user: settings?.user_avatar ?? '',
        activeCharacter: settings?.active_character ?? '',
        activeGroup: settings?.active_group ?? null,
        characterCount: Array.isArray(characters) ? characters.length : null,
        // Chat Completion 走 oai_settings，Text Completion 才看 max_context/amount_gen。
        context: source && source !== 'unknown' && oai.openai_max_context !== undefined
            ? { max: oai.openai_max_context, amount: oai.openai_max_tokens }
            : { max: settings?.max_context ?? null, amount: settings?.amount_gen ?? null },
        purge: purge && {
            enabled: !!purge.enabled,
            strength: purge.strength,
            mode: purge.mode,
            position: purge.systemPosition,
            guard: !!purge.guardEnabled,
            boost: !!purge.boostEnabled,
            retry: !!purge.retryEnabled,
            depth: purge.depth,
        },
        sceneGate: gate && {
            enabled: !!gate.enabled,
            mode: gate.mode,
            judge: !!gate.judgeEnabled,
            window: gate.window,
            sticky: gate.sticky,
            triggers: String(gate.triggers ?? '').split('\n').filter(line => line && !line.trim().startsWith('#')).length,
        },
    };
}

/** 摘要 -> 适合终端看的多行文本。 */
export function formatStatus(summary) {
    const lines = [];
    const push = (key, value) => lines.push(`${key.padEnd(16)} ${value}`);
    push('provider', `${summary.provider} · ${summary.model || '(未选模型)'}`);
    push('api', summary.api);
    push('user', summary.user);
    push('character', summary.activeCharacter || (summary.activeGroup ? `group:${summary.activeGroup}` : '-'));
    push('characters', summary.characterCount ?? '?');
    push('context', `${summary.context.max ?? '?'} 最大 / ${summary.context.amount ?? '?'} 生成`);
    if (summary.purge) {
        const p = summary.purge;
        push('purge', `${p.enabled ? 'on' : 'off'} · ${p.strength} · ${p.mode}/${p.position} · guard:${p.guard ? 'on' : 'off'} · boost:${p.boost ? 'on' : 'off'} · retry:${p.retry ? 'on' : 'off'}`);
    } else {
        push('purge', '未安装');
    }
    if (summary.sceneGate) {
        const g = summary.sceneGate;
        push('scene gate', `${g.enabled ? 'on' : 'off'} · ${g.mode} · judge:${g.judge ? 'on' : 'off'} · window:${g.window} · sticky:${g.sticky} · ${g.triggers} 条触发词`);
    } else {
        push('scene gate', '未安装');
    }
    return lines.join('\n');
}
