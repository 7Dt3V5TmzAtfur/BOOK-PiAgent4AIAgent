# 01-loop —— 用真实 LLM 跑通 ReAct 核心循环（第 1 章 demo）

## 目标是什么

验证第 1 章的 ReAct 运行循环：**每轮上下文 = 相对稳定的前缀（系统提示词 + 工具定义）+ 累积的消息历史**（`ai-agent-book/book/chapter1.md` L204），**模型回复不含 `tool_calls` 即为停止条件**（chapter1.md L210-227 运行循环伪代码，`main.ts` 的 for 循环逐行对应 L213-227，注释标有行号），工具结果经 `tool_call_id` 与调用请求关联（chapter1.md L120、L208），相互独立的调用可并行执行（chapter1.md L223），推理与行动交替（chapter1.md L198）。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过）。22.6–23.5 可用 `node --experimental-strip-types main.ts`；更早版本不支持。
  - 说明：规格原文写作 `main.mjs`（Node≥18 零依赖单文件）；按 agent-lab 平台约定实现为 `main.ts`（仅用 erasable TS 语法、零依赖、单文件），运行机制与规格完全一致。
- **需要本地 LLM 服务**：OpenAI 兼容的 `/chat/completions`（非流式，支持 tool_calls）。默认地址 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。请按你的本地网关方式启动服务并确认端口可达。
- 本 demo **无模拟回退**：API 不可达或鉴权失败时如实打印错误并以退出码 1 结束。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/01-loop/main.ts
```

可选：用环境变量覆盖内置的 LLM 常量 —— `AGENT_LLM_BASE_URL`、`AGENT_LLM_API_KEY`、`AGENT_LLM_MODEL`（例如排查 API 故障时可指向一个不存在的端口观察失败路径）。

## 会得到什么结果

真实运行输出要点（2026-11-28 实际运行，退出码 0，用时数秒）：

- `[1]` 打印机制说明（稳定前缀 + 累积历史、停止条件）；`[2]` 打印任务、两个工具与 10 轮上限。
- `[轮1] messages=2条 → 请求模型`：模型先输出一段 `模型思考`（对应书 L198 的 reasoning 字段），随后**一次发出 3 个 `tool_calls`** —— `get_current_time({})`、`get_weather({"city": "北京"})`、`get_weather({"city": "上海"})`，对应书 L223「相互独立的调用可并行执行」。
- 逐条打印执行结果：
  - `执行 get_current_time({}) → {"datetime":"2026-11-28 10:00:00","timezone":"Asia/Shanghai"}`
  - `执行 get_weather({"city": "北京"}) → {"temp":28,"sky":"晴"}`
  - `执行 get_weather({"city": "上海"}) → {"temp":22,"sky":"多云"}`
  - 每条结果以 `{role:"tool", tool_call_id, content}` 回填，`messages` 由 2 条增至 6 条。
- `[轮2] messages=6条 → 请求模型`：模型不再请求工具，输出最终文本（时间、两地天气与穿衣建议表格）。
- `[停止] 模型未请求工具` + `最终回答: …`（书 L220-221 的停止条件触发）。
- `[3] 统计: 总轮数=2 | 模型调用次数=2 | 工具调用次数=3`，结尾 `demo 完成`，退出码 0。
- API 不可用时（如 `AGENT_LLM_BASE_URL=http://127.0.0.1:9`）：stderr 打印 `[错误] LLM API 请求失败（网络/超时）: fetch failed`，退出码 1，不做任何模拟。

## 观察什么

- **messages 条数增长：2 → 6**（控制台只打印两次请求时刻的长度：`[轮1] messages=2条`、`[轮2] messages=6条`）。轮 2 的 assistant 消息回填后历史增至 7 条，但循环随即停止、不再有 `[轮N]` 打印——这一步只能读 `main.ts:140` 的 push 推算。每轮请求都携带全量历史（书 L174「每次调用模型，Harness 都要把相对稳定的前缀和不断增长的消息历史一起发给模型」）。对照实验 1-1 的「移除历史消息」组（书 L188）：没有累积历史，先前完成的工作不进入下一轮上下文，模型反复重复调用、耗尽轮数预算。
- **并行独立调用**：第 1 轮模型是否一次发出 3 个 `tool_calls`（书 L223）。可从输出直接观察的是**按顺序一一对应**：三条 `执行 名字(参数) → 结果` 行的顺序与模型发出调用的顺序一致，每条结果恰好对应一条 tool 消息按序回填（书 L120/L208 的关联机制）。注意 demo 不打印原始 `tool_call_id`（`main.ts:168` 只输出名字+参数+结果，ID 仅在 `main.ts:170` 回填时使用）——想亲眼核对三个不同 ID，可在 `main.ts:170` 前自行加一行 `console.log(call.id)`。
- **停止条件**：某轮响应无 `tool_calls` 即停止（书 L220-221）。书中同段提示「生产系统的验证与退出机制将在后文展开」（L210）——demo 的 10 轮上限只是兜底，不是真正的退出机制。
- **观测改变下一步**：对比第 1 轮的 `模型思考`（请求工具）与第 2 轮（基于观测作答），体会书 L198「根据工具返回的观测调整计划」的 ReAct 交替。
- **失败注入实验**：把 `main.ts` 里 user 消息的城市换成「广州」重跑，模型会收到 `{"error":"未知城市"}`，观察它如何利用错误观测调整行为（书 L156「上下文适应」）。
- **权衡：全量重发 vs 上下文压力**。demo 每轮无脑重发全部历史，实现最简单、信息最完整；但书 L166 指出「一次 LLM 调用能接收的信息量受上下文窗口限制」——长会话需要截断/压缩，这正是后续章节与工业 Harness 的用武之地。

## 学习到了什么

- **机制**：ReAct 循环的全部骨架只有五步 —— 组装上下文（稳定前缀 + 全量历史）→ 请求模型 → 回填 assistant 消息 → 有 `tool_calls` 则逐个执行并以 `tool_call_id` 回填观测 → 无 `tool_calls` 即停止。`tool_call_id` 是模型把自己的多个并行调用与观测对上号的唯一线索，丢掉它或对错号，第二轮求和/汇总就会读错数据（书 L208 的复算示例）。
- **权衡**：上下文完整性（全量重发，进度可积累）vs 窗口与成本（长轨迹必须压缩）；顺序执行（输出可读）vs 并行执行（书 L223，独立调用本可同时跑，工业 Harness 会并行调度）；停止条件简单（无 tool_calls）vs 生产系统需要的验证与退出机制（书 L210 明确说生产系统不止于此）。
- **边界**：两个工具都是返回固定数据的查表函数，没有真实环境效应与不确定性；停止条件依赖模型「自觉」，若模型陷入循环只能靠轮数上限兜底；本 demo 假设 API 可用且响应结构合规，网络/鉴权失败即退出，不做降级。
- **Pi 对照**（并入本段）：
  - `pi/packages/agent/src/agent-loop.ts:172-330` 的 `runLoop`：外层 `while(true)` + 内层 `while (hasMoreToolCalls || pendingMessages)` 的双循环对应本 demo 的 for 循环；本 demo 的 `calls.length === 0 → 停止` 对应 pi 的 `hasMoreToolCalls = false`（`agent-loop.ts:271`、`agent-loop.ts:281`）。
  - `pi/packages/agent/src/agent-loop.ts:267-287`：过滤 `toolCall` 内容块、批量执行 `executeToolCalls`、把结果逐条 push 进 `currentContext.messages`（`agent-loop.ts:283-286`）—— 与本 demo 的 dispatch + append（书 L223-226）一一对应。
  - `pi/packages/coding-agent/docs/how-pi-works.md:9-13`：请求由 system prompt、活动分支历史与工具定义组装（L9）；「executes each tool call, and records the results. That completes one turn. If tool results or queued messages require another model request, Pi starts another turn. Otherwise, the run ends.」（L11）—— pi 的继续条件是「工具结果或排队消息还需一次模型请求」；本 demo 无中途消息注入，停止条件相应简化为「无 `tool_calls` 即停」，与 pi 的无工具结果分支同型。
  - **工业实现与 demo 的差异**：pi 的上下文是树形 session 的活动分支（`how-pi-works.md:5`），demo 是平面数组；pi 以 `stopReason`（error/aborted/length）参与循环控制（`agent-loop.ts:254`、`agent-loop.ts:276-281`），demo 只看「有无 tool_calls」；pi 支持 steering/follow-up 消息注入、compaction 钩子与事件流（`agent-loop.ts:185`、`agent-loop.ts:194-217`、`agent-loop.ts:311-317`），demo 每轮固定全量重发、无中途注入；pi 的工具经真正的 Harness 执行——参数校验 `validateToolArguments`（在 `prepareToolCall` 内调用，`agent-loop.ts:736`）、顺序/并行批量调度（`executeToolCalls` 的两个分支，`agent-loop.ts:529-532`）、可终止（`prepareToolCall` 的 `signal?.aborted` 分支，`agent-loop.ts:718-724`）、截断消息的工具调用整体判失败（`stopReason === "length"` 时改走 `failToolCallsFromTruncatedMessage`，`agent-loop.ts:276-278`）；demo 是返回固定数据的同步查表函数。
