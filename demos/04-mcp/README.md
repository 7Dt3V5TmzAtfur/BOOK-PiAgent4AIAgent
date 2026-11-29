# 04-mcp —— MCP stdio 最小客户端：三次 JSON-RPC 往复走通握手与调用

## 30 秒版本

**定理**：三次 JSON-RPC 往复：握手谈版本、清单拿定义、调用拿结果。

```mermaid
sequenceDiagram
    participant C as 客户端 main.ts
    participant S as 服务器 server.mjs
    C->>S: 1 spawn 子进程（stdio 双管道）
    C->>S: 2 initialize（protocolVersion/capabilities/clientInfo）
    S->>C: 2 同 id 响应，版本校验通过
    C->>S: 3 notifications/initialized（无 id、无响应）
    C->>S: 4 tools/list
    S->>C: 4 echo 定义，注册名 mcp__demo__echo
    C->>S: 5 tools/call echo
    S->>C: 5 返回 "echo: hello mcp"，isError:false
    C->>S: 6 stdin.end()，服务器读到 EOF 自行退出
```

**开始前你需要知道的 3 件事**

- MCP 分宿主/客户端/服务器三角色，宿主管模型交互、上下文与权限（chapter4.md L122）。
- `tools/list` 返回名称+描述+`inputSchema`，`tools/call` 发起调用（chapter4.md L124）。
- 版本协商两路线：书配套实现逐请求携带版本（2026-07-28），早期用 `initialize` 握手（chapter4.md L126）——本 demo 走握手路线；stdio=本地子进程+新行分隔 JSON-RPC（L132）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；v26.4.0 实测通过）；22.6–23.5 加 `--experimental-strip-types`。用到 `import.meta.dirname`（Node ≥ 20.11）。
- 无需 LLM、无需网络：全程无模型参与。文件就两个：`main.ts`（最小客户端）与 `server.mjs`（夹具服务器），零依赖，只用 Node 内置模块。

## 后做什么

```bash
cd agent-lab/demos/04-mcp && node main.ts    # 约 1 秒，退出码 0
```

- 无可选参数；重跑输出逐字节一致（无时间戳、无 pid 进 stdout）。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] spawn("node", [server.mjs], { stdio: ["pipe","pipe","pipe"] })：夹具服务器作为本地子进程启动  ← [a]
[2] 往复 1 initialize（id:1）：params 含 protocolVersion:"2025-06-18"
    响应回同 id 与 {protocolVersion, capabilities:{tools:{}}, serverInfo:{…}}；协议版本校验通过   ← [b]
    通知 {"method":"notifications/initialized"}（无 id、无响应）
[3] 往复 2 tools/list（id:2）：{tools:[{name:"echo", description:"原样返回输入文本", inputSchema:{…}}]}
    命名规则 mcp__demo__echo；替换规则演示 get-weather 2 → mcp__demo__get_weather_2              ← [c][d]
[4] 往复 3 tools/call（id:3）：{"name":"echo","arguments":{"message":"hello mcp"}}
    响应 "echo: hello mcp"、isError:false；[mcp__demo__echo] -> 同文本；自检通过                   ← [e]
[5] child.stdin.end() → 子进程自行退出（3 秒兜底 SIGTERM）；退出码 0；结尾 demo 完成              ← [f]
```

重跑输出逐字节一致；服务器启动信息（含 pid）只进 stderr、失败时才打印，不污染 stdout 的 JSON-RPC 帧。

## 观察什么

- 看输出 [a][b]：服务器是本地子进程，传输即 stdin/stdout（chapter4.md L132）；响应逐一回带请求 id——按 id 路由回等待中的请求（`main.ts` pending 表），通知无 id 不占路由位（chapter4.md L124）。
- 看输出 [b]：pi 的 connect 顺序=启动传输 → initialize → 校验版本 → 记录 serverInfo/capabilities → 发 initialized → 置 connected（client.ts:205-251）——demo 的 [2] 逐步复刻。
- 看输出 [b]：pi 默认携带 LATEST_PROTOCOL_VERSION="2025-11-25"（protocol/types.ts:4），应答须在 SUPPORTED_PROTOCOL_VERSIONS 内（client.ts:236-238）；仅 streamable-http 逐请求带 MCP-Protocol-Version 头（client.ts:243、streamable-http.ts:286-288、:391），stdio 不带。
- 看输出 [c]：协议名 echo 与注册名 mcp__demo__echo 是两个命名空间，tools/call 放 echo——绑定是「同名工具混淆」防线的一部分（chapter4.md L146）；该命名也是 code mode 脚本的调用标识（naming.ts:12-16）。
- 看输出 [c][d]：非 `[A-Za-z0-9_]` 一律变 `_`，get-weather 2 与 get_weather_2 因此撞名——pi 用 64 字符上限 + sha256 前 8 位后缀解决（naming.ts:9-10、:23、:24-26），demo 只实现替换规则。
- 看输出 [e]：工具失败按 MCP 约定用 isError:true 的结果表达——只有协议层问题（未知方法 → -32601、坏 JSON → -32700）才用 JSON-RPC error。
- 看输出 [f]：end stdin → 服务器读到 EOF 自行退出，不是强杀——对照 pi 三级阶梯 stdin → SIGTERM → SIGKILL（stdio.ts:170-183）；pi 另用进程组清理服务器子进程（stdio.ts:106-115），demo 单进程无需。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 传输帧 | `JSON.stringify(message)+"\n"`，两侧手写 | stdio send 同款一帧一行（stdio.ts:147-154） | stdio 本质=本地子进程+新行分隔 JSON-RPC（L132） |
| 握手版本 | 固定 "2025-06-18"，不一致即失败 | 默认 LATEST="2025-11-25"，应答须在支持列表（protocol/types.ts:4、client.ts:236-238） | 书 L126 两说并列，pi 走握手协商 |
| 逐请求版本头 | 无（stdio） | 仅 streamable-http 带版本头（client.ts:243、streamable-http.ts:391） | 握手已谈妥，stdio 无需携带 |
| 清单获取 | 单工具单页 | listAll 分页 + 重复游标检测（client.ts:297-299、:365-377） | 书 L124/L130：清单可分页、须读完 |
| 调用校验 | 手写 `isError===false` + 文本匹配 | callTool 原样传 name 并校验结果（client.ts:379-385、:147） | "2026-07-28" 在 pi 只是 structuredContent 放宽的修订版本 |

边界：demo 不含 resources/prompts 原语、细粒度能力协商与第三方接入审查（chapter4.md L142-148）——那些是宿主层安全机制，协议层只负责忠实搬运定义与结果。

出处：书 `chapter4.md` L122、L124、L126、L130、L132、L142-148（L146 服务器身份与工具名绑定）；Pi `pi/packages/mcp/src/client.ts:147、:205-251、:236-238、:243、:297-299、:365-377、:379-385`、`pi/packages/mcp/src/protocol/types.ts:4`、`pi/packages/mcp/src/naming.ts:9-10、:12-16、:23、:24-26`、`pi/packages/mcp/src/transports/stdio.ts:106-115、:147-154、:170-183`、`pi/packages/mcp/src/transports/streamable-http.ts:286-288、:391`。
