# 06-events —— 同一批"处理中来件"的两种注入时序与三种处置（第 6 章 demo）

## 目标是什么

验证第 6 章"事件处理机制"：同一批 3 条"处理中来件"（A1 改口径、A2 独立问句、A3 补充要求）在 **steering / followUp 两种注入时序**与 **cancel / queued / parallel 三种处置**下的不同命运。机制出处：统一事件信封字段（`ai-agent-book/book/chapter6.md` L156-166）、事件循环（chapter6.md L221）、安全点（chapter6.md L227）、三种处理策略（取消式 L237、队列式 L239、并行 L241）、紧急度路由（L245-247）。pi 实现参照：双队列 `PendingMessageQueue`（`pi/packages/agent/src/agent.ts:149-180`）、steer/followUp 语义注释（`agent.ts:307-315`）、注入时机（`pi/packages/agent/src/agent-loop.ts:219-226,304,310-317`）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。22.6–23.5 可加 `--experimental-strip-types`。
  - 说明：规格 mechanism 字段原文写"单文件 Python（仅 stdlib）"；按 agent-lab 平台约定（Node 直接跑 erasable TS、单文件 `main.ts`、`node main.ts` 自查）实现为 `main.ts`（与 01-loop demo 对 `main.mjs` 规格的处理方式相同），机制语义逐条对应规格。
- **默认运行不需要 LLM 服务**：全脚本化，零 API 调用，无网络依赖。
- 仅 `--live` 需要：OpenAI 兼容 `/chat/completions`，默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。不可达 / 限流 / 返回不合规时**逐事件**回退内置规则并标注 `[rule-fallback]`，照常退出 0。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/06-events/main.ts          # 默认：全脚本化，不调 API
node /Users/a/Downloads/agent-book/agent-lab/demos/06-events/main.ts --live   # LLM 三分类路由（失败回退 [rule-fallback]）
```

无可选参数。总时长 <1 秒。

## 会得到什么结果

真实运行要点（2026-11-28 实测 `node main.ts`，退出码 0，用时 0.08s）：

- `[1]` 场景设置：主任务「整理销售数据」3 轮计划（轮1 analyze_data 5tick→「近三个月全量」→ 轮2 summarize → 轮3 report）、信封字段清单、路由规则表、双队列与注入时序说明。
- `[2]` **S1a steering 时间线**：t2/t4 A1/A3 进 steering 队列、t3 A2 进并行会话#2；t5 安全点 `drain steering 队列(all) → [A1,A3] 与工具结果一起交给决策`；t6 轮2 决策 `已见[A1,A3] → 汇总范围=最近一个月 → summarize`；t8 轮3 `报告语言=中文 → report`；run 汇总 `轮数=3 | run数=1 | 会话数=2`。
- **S1b followUp 时间线**：轮1–轮3 全部 `已见[（无）]`，按全量跑完（summarize 全量、report 英文（默认））；t10 `run1 结束 → drain followUp 队列 → [A1,A3] 启动 follow-up run`；run2 轮F1 `汇总范围=最近一个月（基于 run1 全量分析过滤）`、轮F2 report(中文)；`轮数=5 | run数=2 | 会话数=2`。
- **S1 对比表**：A1/A3 首次被决策看见 = 轮2（steering）vs 轮F1（followUp）；统计行给出两种时序的 run数/会话数/轮数。
- `[3]` **S2a 强制 cancel**：t2 `发停止信号；新事件进入决策上下文`、t2 `停止信号生效 → analyze_data 中止于 2/5（保存已完成消息与工具进度）`；t3/t4 A2/A3 无在跑工具直接进决策上下文；t5 轮2 `重新确认任务（范围=最近一个月←A1, 报告语言=中文←A3）→ re_analyze(共3tick)`；`轮数=4`（比计划多一轮重新确认）。
- **S2b 强制 queued**：A2 也进队列，轮2 被主决策经 reply 路由顺带回复；`会话数=1`。
- **S2c 强制 parallel**：3 个独立会话#2–#4 立即回答；主任务仍 3 轮按全量（summarize 全量、report 英文（默认））；`会话数=4`。
- **S2 对比表**：A1 在 cancel 下 `analyze_data 中止于2/5（进度保存）→ re_analyze 3/3 接替`；A1–A3 在 parallel 下首见列均为 `—(未进主决策)`。
- `[4]` 去重检查：`注入 A1-resend dedupe_key=app:msg:A1 → dropped duplicate`；结尾 `demo 完成`。
- **--live 实测**：本地网关对 3 条事件返回 HTTP 429（限流），逐事件打印 `[rule-fallback] LLM 分类失败（HTTP 429）→ 回退内置规则`，时间线标注 `queued[rule-fallback]` / `parallel[rule-fallback]`，退出码 0。LLM 成功时同位置显示 `queued[llm:<理由>]`（成功分支在 `main.ts` 的 `llmClassify`，本次网关持续限流未能演示成功分支）。

## 观察什么

- **首次可见轮次 = 注入时序的全部差别**：A1/A3 在 steering=轮2、followUp=轮F1(run2)。同一事件唯一区别是进了哪条队列——对应 pi 的注释 "steer: injected after the current assistant turn finishes" vs "followUp: run only after the agent would otherwise stop"（`pi/packages/agent/src/agent.ts:307-315`）与 "Steers are placed after the current tool round and join the running work. Follow-ups … start the next run"（`pi/packages/durable/README.md:642-643`）。
- **汇总口径分叉**：轮2 汇总范围 S1a=最近一个月、S1b=全量（chapter6.md L239「模型同时读取结果与新条件，再决定筛选或重查」）。followUp 的代价是主 run 产出作废一半（英文全量报告被 run2 重写），收益是 3 轮主工作完全不被打断——盯住两张时间线里 `已见[（无）]` 与 `已见[A1,A3]` 的对照。
- **中止成本与重做量**：S2a 中止于 2/5——停止信号发出后执行器仍完成当前 tick 才响应（chapter6.md L229「执行器需要接收取消信号，并报告实际状态」），进度保存后由 re_analyze 3/3 接替、多出一轮重新确认（L237「保存已完成消息、工具状态与取消回执…重新确认任务」）。对比项：cancel 越晚重做越少但等待越久；queued 零重做但决策滞后到安全点。
- **run 数 / 会话数 / 轮数三元的漂移**：S1a 1run/2会话/3轮 → S1b 2run/2会话/5轮；S2a 1run/1会话/4轮（多一轮重新确认）→ S2c 1run/4会话/3轮。parallel 用「多开会话」换即时响应，代价是主任务对 A1/A3 视而不见（对比表首见列全为 `—`）。
- **确定性规则 vs 语义分类**：默认走关键词规则表（`main.ts` 的 `ROUTE_RULES`，即 chapter6.md L247「轻量级分类模型」建议的零成本下界）；`--live` 换 LLM。书中权衡句：chapter6.md L249「每条新消息都这样判断一次，调用费用会随消息量增长，真正紧急的消息也得等模型给出标签才能往下走」。
- **去重按键不按 id**：重发事件 id 可以不同（A1-resend），dedupe_key 相同即 `dropped duplicate`（chapter6.md L171：用户对话只按客户端消息 ID 去重，两次说"退款"是两条消息）。

## 学习到了什么

- **机制**：一条"处理中来件"的命运由两个正交维度决定——注入时序（steering=轮间安全点 drain 并与工具结果一起进决策上下文，chapter6.md L239；followUp=主 run 全部轮结束后 drain 并启动后续 run）与处置策略（cancel 发停止信号中止在跑工具、保存进度、新事件直接进决策上下文；queued 进队列等下一安全点；parallel 独立会话即时回答）。事件循环（chapter6.md L221）每 tick：取事件→更新任务状态→决策；工具按 tick 推进，轮末即安全点（L227）。
- **权衡**：响应及时（cancel/parallel 立即处置）vs 决策连贯（queued 不打断但要等安全点）；打断成本低（queued/parallel 零重做）vs 上下文吸收（cancel/steering 让新消息改写本轮产出）；会话隔离干净（parallel）vs 任务对齐（答案不进主任务上下文，主任务轮次不变）。
- **边界**：
  - 规格可观察项写"cancel 下 t4 中止 analyze_data（完成 2/5 tick）"——单调 tick 模型下"t4 中止"与"完成 2/5"互斥（到 t4 至少 4 个 tick 已流逝）。实现取"首个携带 cancel 的到件在其所在 tick 末生效"：t2 中止、完成 2/5、A3@t4 进入下一轮重新确认，保留规格的两个关键数字（2/5 与 A3 重新确认）。
  - S2 的"强制处置"是对比实验：真实系统不应把「报告用中文写」强行 cancel（无在跑工具可中止时 cancel 退化为"进决策上下文"）；处置应由路由（L245-247）决定，S2 只用于固定变量对比。
  - 决策脚本按"已见消息"确定性分支而非真模型：工具结果、并行会话回答均为预置文案；`--live` 的 LLM 也只负责三分类，不改决策脚本；分类失败逐事件回退，缓存按消息文本（同文本只调一次）。
  - 安全点粒度是脚本设定（每轮末 + 取消后整理窗口 2 tick）；真实运行时的安全点在"一次生成结束或工具结果补齐后"（chapter6.md L227）。
- **Pi 对照**（并入本段）：
  - `pi/packages/agent/src/agent.ts:149-180` `PendingMessageQueue`：mode=all 时 `peek()` 返回全量切片、one-at-a-time 只取首条，`drain()=peek+slice`——demo 的 `PendingMessageQueue`（main.ts）逐行对应；pi 默认两种队列都是 one-at-a-time（`agent.ts:255-256`），demo 场景用 all 并保留 one-at-a-time 分支。
  - `pi/packages/agent/src/agent.ts:197-198`：Agent 持有 `steeringQueue`/`followUpQueue` 两个实例——demo 的 `sq`/`fq` 对应。
  - `pi/packages/agent/src/agent-loop.ts:219-226`：下次 assistant 响应前把 prepared+pending 消息推入上下文——对应 demo「安全点 drain → 与工具结果一起交给决策」；`agent-loop.ts:304` 每轮末重新拉取 steering——对应 `endRound()` 的 drain；`agent-loop.ts:310-317`：run 将停时取 followUpMessages 并 `continue` 开下一 run——对应 demo 的 follow-up run。
  - `pi/packages/coding-agent/docs/how-pi-works.md:13`：「Steering messages enter after the current assistant turn. Follow-up messages enter after the agent has finished its pending work.」——S1 两列时间线就是这两句话的脚本化。
  - **工业实现与 demo 的差异**：pi 真取消靠 `AbortController` 信号贯穿流式请求与工具执行（`agent.ts:182-186` `ActiveRun.abortController`，signal 传入 `agent-loop.ts` 各步），demo 用 `abortPending` 标志在 tick 末模拟执行器协作取消（chapter6.md L229 的 `ctx.Done()` 类比）；pi 取消当前 run 会把 queued 消息退回编辑器（how-pi-works.md:13），demo 按 chapter6.md L237 保留队列项标识并继续重新确认；pi 无"tick"概念，turn 由模型停止原因驱动，demo 用固定 tick 数逼近"长工具执行中途来件"；demo 的并行会话是打印的假会话，pi 中是真正的独立会话实例。
