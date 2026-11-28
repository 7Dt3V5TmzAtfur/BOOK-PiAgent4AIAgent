# 04-mcp：MCP stdio 最小客户端与夹具服务器

## 目标是什么

验证 MCP 用"新行分隔 JSON-RPC over stdio"让宿主侧客户端与本地子进程服务器完成 `initialize` 握手、`tools/list` 清单获取、`tools/call` 调用三次往复的机制（出处：`ai-agent-book/book/chapter4.md` L122 宿主/客户端/服务器三角色；L124 `tools/list` + `inputSchema` + `tools/call`；L126 `initialize` 握手与版本协商；L132 stdio 本地子进程传输）。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过）。22.6–23.5 可用 `node --experimental-strip-types main.ts`；更早版本不支持。demo 用到 `import.meta.dirname`（Node ≥ 20.11 引入），被上面的门槛覆盖。
- 不需要 LLM 服务：本 demo 全程无模型参与（`needsLLM: false`），也不需要网络。
- 文件就两个：`main.ts`（最小客户端）与 `server.mjs`（夹具 MCP 服务器），均零依赖，只用 Node 内置模块。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/04-mcp
node main.ts
```

无可选参数；全自动跑完，总时长约 1 秒，正常以退出码 0 结束。

## 会得到什么结果

真实运行（`node main.ts`）输出要点，逐条对应：

- `[1]` 打印 `spawn("node", [server.mjs], { stdio: ["pipe", "pipe", "pipe"] })`，夹具服务器作为本地子进程启动。
- `[2]` 第 1 次往复：`── 请求 ──` 与 `── 响应 ──` 两段完整 JSON。请求 `id: 1`、`method: "initialize"`、params 含 `protocolVersion: "2025-06-18"`、`capabilities: {}`、`clientInfo`；响应回同样的 `id: 1` 与 `{protocolVersion, capabilities:{tools:{}}, serverInfo:{name:"demo",version:"1.0.0"}}`，随后一行 `协议版本校验通过`；再打印通知 `{"jsonrpc":"2.0","method":"notifications/initialized"}`，标注"无 id、无响应"。
- `[3]` 第 2 次往复：`tools/list`（id: 2）返回 `{tools:[{name:"echo", description:"原样返回输入文本", inputSchema:{...}}]}`；命名规则行 `` `mcp__${server}__${tool}` = `mcp__${demo}__${echo}` → mcp__demo__echo ``；替换规则演示行 `get-weather 2 → mcp__demo__get_weather_2`；最后 `注册工具名: mcp__demo__echo`。
- `[4]` 第 3 次往复：`tools/call`（id: 3）params 为 `{name:"echo", arguments:{message:"hello mcp"}}`，响应 `content[0].text` 为 `"echo: hello mcp"`、`isError:false`；结果行 `[mcp__demo__echo] -> "echo: hello mcp"`，随后 `自检通过`。
- `[5]` 关闭序列：`child.stdin.end()` → 等待子进程自行退出（3 秒兜底 SIGTERM），打印 `子进程退出码: 0`。
- 最后一行 `demo 完成`，进程退出码 0。重跑输出逐字节一致（无时间戳、无 pid 进 stdout）。

## 观察什么

- **id 配对**：三次请求 id=1/2/3，响应逐一回带相同 id——客户端按 id 把响应路由回等待中的请求（`main.ts` 的 `pending` 表）；通知没有 id，所以永远不占路由位。对应书中"客户端发送 `tools/call`，服务器执行后返回结果"（chapter4.md L124）。
- **版本协商字段**：`initialize` 响应里的 `protocolVersion / capabilities / serverInfo` 三件套。书中说配套实现已采用 2026-07-28 逐请求携带协议版本（L126），本 demo 演示的是书中同一段指出的"早期版本"路径——`initialize` 握手建立会话，客户端校验版本不一致即失败（照 `client.ts:236-238`）。
- **两层工具命名**：协议名 `echo`（服务器认识）与注册名 `mcp__demo__echo`（模型看到）是两个命名空间；`tools/call` 的 params 里放的是 `echo`。这一绑定正是"同名工具混淆"防线的一部分（chapter4.md L146：宿主应保留服务器身份与工具名称的绑定）。
- **命名替换规则**：非 `[A-Za-z0-9_]` 一律变 `_`，因此 `get-weather 2` 与 `get_weather_2` 会映射到同一个注册名——书中提到的冲突在工业实现里用 64 字符上限 + sha256 哈希后缀解决（`naming.ts:9-10, 24-26`）。
- **关闭序列**：客户端 `end` stdin，服务器读到 EOF 自行以 0 退出——不是强杀。对照 pi 的三级阶梯 stdin → SIGTERM → SIGKILL（`stdio.ts:170-183`），干净的夹具服务器只需要第一级。
- **确定性**：重跑两次输出逐字节一致；服务器启动信息（含 pid）只进 stderr 缓冲，失败时才打印，不污染 stdout 的 JSON-RPC 帧。

## 学习到了什么

- **机制**：MCP 把"工具发现"（`tools/list` 返回名称 + 描述 + `inputSchema`）与"工具调用"（`tools/call`）标准化，宿主/客户端/服务器三角色分工（chapter4.md L122、L124）；stdio 传输的本质就是"本地子进程 + 新行分隔 JSON-RPC"（L132），发送端每帧 `JSON.stringify(message) + "\n"`（`pi/packages/mcp/src/transports/stdio.ts:147-154`），demo 的 `server.mjs` 与 `main.ts` 两侧都照此实现。
- **握手顺序**：pi 的 `connect()` 是 启动传输 → `initialize` 请求 → 校验 `protocolVersion` → 记录 serverInfo/capabilities → 发 `notifications/initialized` → 置 connected（`client.ts:205-251`）；demo 的 `[2]` 逐步复刻这一顺序。权衡：握手把版本与能力一次性谈妥，换来之后每条消息不必再携带版本元数据；代价是握手失败即整条连接不可用。pi 的 mcp 包同样以握手协商为准，未整体改为逐请求携带版本：`initialize` 请求默认携带 `LATEST_PROTOCOL_VERSION`（`pi/packages/mcp/src/protocol/types.ts:4`，当前为 "2025-11-25"），服务器应答的版本必须落在 `SUPPORTED_PROTOCOL_VERSIONS` 内（`client.ts:236-238`）；握手之后只有 streamable-http 传输把协商出的版本放进每个请求的 `MCP-Protocol-Version` 头（`client.ts:243` 调 `setProtocolVersion`，`transports/streamable-http.ts:286-288`、:391），stdio 传输不携带。pi 里 "2026-07-28" 只作为"structuredContent 可为任意 JSON 值"的规范修订版本出现（`client.ts:147`）——书中 L126 的"逐请求携带版本"（2026-07-28）与"握手协商"两种说法并列，pi 走的是后者。
- **tools/call 形状**：pi 的 `callTool` 把 `name` 原样放进 params、`arguments` 可选展开，并对结果做校验（`client.ts:379-385`）；demo 同款结构，校验手写为 `isError === false` 且文本匹配。边界：工具执行失败按 MCP 约定用 `isError:true` 的**结果**表达（demo 的 `server.mjs` 对非字符串 `message` 就这么回），只有协议层问题（未知方法 → `-32601`、坏 JSON → `-32700`）才用 JSON-RPC error。
- **清单获取**：pi 的 `listTools` 走 `listAll` 带 `nextCursor` 分页与重复游标检测（`client.ts:297-299` 及 `client.ts:365-377`）；demo 单工具单页，不做分页——书中 L124"清单可以分页返回"与 L130"客户端是否读完了分页清单"提示了这一生产细节。
- **工具命名**：`mcp__${server}__${tool}` + 非 `[A-Za-z0-9_]` 替换为 `_`（`naming.ts:23`）；工业实现还有 64 字符上限与"净化后碰撞则加 sha256 前 8 位后缀"（`naming.ts:9-10, 24-26`），demo 只实现替换规则（demo 差异）。这一命名同时是 code mode 里脚本调用的标识符（`naming.ts:12-16` 注释）。
- **关闭**：规范关闭序列 end stdin → 等退出 → SIGTERM → SIGKILL（`stdio.ts:170-183`），demo 实现第一级 + SIGTERM 兜底；pi 还额外用进程组清理服务器自己的子进程（`stdio.ts:106-115`），demo 单进程无需（demo 差异）。
- **边界**：demo 不含 `resources`/`prompts` 原语、能力协商的细粒度字段、工具描述投毒与第三方接入审查（chapter4.md L144、L142-148）——那些是宿主层的安全机制，协议层只负责把定义和结果忠实搬运。
