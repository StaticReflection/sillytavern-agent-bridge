# SillyTavern Agent Bridge · 外部控制与调试

把 SillyTavern 变成能被脚本驱动的对象。两条通道，各自独立，装哪条都行：

| 通道 | 需要什么 | 能做什么 |
| --- | --- | --- |
| **A. HTTP 直连**（`stctl.mjs`） | 什么都不用装，只要 ST 地址 | 读角色/聊天/设置，改任意设置（含破甲与场景门控的参数），做设置快照与回滚 |
| **B. 页面扩展**（`index.js` + `bridge-server.mjs`） | 装扩展、跑服务端、ST 页面开着 | 触发一次真实生成、抓取每轮真正发给模型的系统提示、在页面里执行 JS |

直连负责「状态」，页面扩展负责「生成」。生成必须走浏览器里那条 prompt 管线（角色卡、世界书、插件注入都在前端拼），HTTP 接口给不了。

## 结构

```
sillytavern-agent-bridge/
├── stctl.mjs              # 通道 A：直接跟 ST 的 HTTP 接口说话
├── src/st-settings.js     # 设置读写、点路径、类型推断、状态摘要（纯逻辑，可测）
├── index.js               # 通道 B：ST 扩展（面板、轮询、执行、系统提示抓取）
├── bridge-server.mjs      # 通道 B：本地命令队列 + 结果回收
├── cli.mjs                # 通道 B：命令行客户端
├── src/protocol.js        # 通道 B：命令校验、结果外壳、安全序列化（纯逻辑，可测）
├── manifest.json          # 扩展声明
├── style.css              # 扩展面板样式
└── test/                  # 39 个用例
```

## 通道 A：HTTP 直连

```bash
export ST_BASE=http://10.0.0.23:8000     # 你的 ST 地址

node stctl.mjs status                     # provider/模型/角色/两个插件状态
node stctl.mjs chars                      # 角色 + 各自的聊天文件
node stctl.mjs chat --tail 6              # 当前角色最近 6 条
node stctl.mjs settings get extension_settings.st_scene_gate
node stctl.mjs ext set st_scene_gate sticky=1 mode=auto
node stctl.mjs ext set st_purge strength=max guardEnabled=true
node stctl.mjs snapshot make              # 改之前先做快照
node stctl.mjs snapshot restore settings_default-user_20261128-190000.json
node stctl.mjs raw POST /api/characters/all '{}'
```

`status` 的输出就是调试入口：

```
provider         deepseek · deepseek-flash
api              openai
character        default_Seraphina.png
context          8192 最大 / 350 生成
purge            on · standard · system/append · guard:on · boost:on · retry:off
scene gate       on · auto · judge:on · window:3 · sticky:2 · 2 条触发词
```

不需要登录：ST 单用户模式下 `/csrf-token` 给 token、`/api/*` 认 token + cookie，脚本里自动处理。

### 写设置的坑（踩过一次）

`/api/settings/save` 的处理是 `writeFileAtomicSync(path, JSON.stringify(request.body))`——**整个请求体就是 settings.json 的内容**。所以 body 必须是设置对象本身：

```js
POST /api/settings/save   <body = {...完整 settings...}>
```

不能包一层 `{ settings: ..., handle: ... }`。包了之后那份包装对象会被写成设置文件，下一次 `settings/get` 返回的就是它，前端读到空配置——表现是「所有插件设置和当前角色都消失了」。`stctl.mjs` 里已经按正确形状发送，注释也留在函数上方。

救回来的办法（如果别处再犯）：`snapshot list` 找最近的 `settings_<handle>_<时间>.json`，然后 `snapshot restore <name>`；或者把之前抓到的完整设置对象原样 POST 回 `/api/settings/save`。

## 通道 B：页面扩展

给「跑一次真实生成并看它到底发了什么」用。

```bash
node bridge-server.mjs --port 8799 --log ./bridge.log
# ST 在另一台机器上时：
node bridge-server.mjs --host 0.0.0.0 --port 8799
```

装扩展：把整个目录放进 `<SillyTavern>/data/<用户>/extensions/third-party/sillytavern-agent-bridge/`，刷新页面，扩展设置里出现「SillyTavern Agent Bridge」。

面板里两项要对：

- **服务端**：ST 与本机同机填 `127.0.0.1`；ST 在别的设备上填**跑服务端那台机器的内网 IP**（例如 `10.0.0.22`）。
- **端口**：默认 `8799`。
- 勾「启用通道」，状态变 `已连接`。

```bash
node cli.mjs state            # 对话、角色、两个插件设置、系统提示里的标记
node cli.mjs promptLast       # 这一轮真正发出去的系统提示全文
node cli.mjs chatTail '{"n":5}'
node cli.mjs generate         # 触发一次生成
node cli.mjs slash '{"text":"/scene-status"}'
node cli.mjs evaluate '{"code":"ctx().chat.length"}'
```

## 调试剧本

**破甲没生效？** 先看 `state.prompt`：

```bash
node stctl.mjs status                        # 开关层
node cli.mjs state | jq .prompt              # 注入层
# {"purge":true,"sceneGate":false,"boosted":true,"systemChars":18342}
```

`purge:true` 还不听话 → `promptLast` 看块的位置和内部顺序（main → guard → boost）。

**场景门控没按预期开关？** 触发词与粘滞是纯状态机，直接改参数复现：

```bash
node stctl.mjs ext set st_scene_gate sticky=0 window=1
node cli.mjs generate
node stctl.mjs ext set st_scene_gate sticky=2 window=3
```

**对比一次改动前后的真实 prompt：**

```bash
node cli.mjs promptLast > before.txt
node stctl.mjs ext set st_purge strength=max
node cli.mjs generate
node cli.mjs promptLast > after.txt
diff -u before.txt after.txt
```

**面板里到底存了什么：**

```bash
node cli.mjs evaluate '{"code":"[...document.querySelectorAll(\"input[id^=stp_],input[id^=sg_]\")].map(e=>e.id+\"=\"+(e.type===\"checkbox\"?e.checked:e.value))"}'
```

## 安全边界

- 通道 A 用 ST 自己的接口，权限等于你在这个 ST 上的权限；能把设置改坏，所以带 `snapshot`。
- 通道 B 服务端默认只绑 `127.0.0.1`；`--host 0.0.0.0` 是为了跨设备，绑了之后同网段谁都能连，只在信任的网络上用。
- 扩展默认关闭，不勾不发请求；关掉立刻停轮询。
- 「允许执行 JS」默认开——这个扩展的意义就是能改状态；关掉只影响 `evaluate`，其它命令照常。

## 测试

```bash
node --test test/*.test.mjs   # 39 passing
```

覆盖：命令校验、结果外壳、截断、循环引用/函数/Error 序列化、设置字符串拆包、点路径读写与不可变性、值类型推断、k=v 解析、消息尾巴归一化、状态摘要与格式化。

## 已知取舍

- 通道 A 读的是服务端设置文件；浏览器里还没保存的改动看不到（前端有 debounce）。要一致就先在页面上等它保存，或者主动 `ext set` 一次。
- 通道 B 轮询 250ms，端到端通常 300ms 内，不适合实时流。
- 单页面。开两个 ST 标签会抢命令。
- 设置键沿用短名 `st_agent_bridge`（面板字段前缀 `stb_`），改名不动存量配置。
