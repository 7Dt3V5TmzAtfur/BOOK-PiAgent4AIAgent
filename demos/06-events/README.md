# 06-events —— 同一批"处理中来件"的两种注入时序与三种处置（第 6 章 demo）

## 30 秒版本

**定理**：来件进哪条队列决定何时被看见；处置策略决定打断多深。

```mermaid
sequenceDiagram
    participant M as 来件 A1、A3
    participant SQ as steering 队列
    participant R as 主 run
    participant FQ as followUp 队列
    Note over M,FQ: S1a steering——轮间隙注入
    M->>SQ: t2/t4 轮中到件，只入队
    SQ->>R: t5 轮末安全点 drain(all)，与工具结果一起进决策
    Note over R: 轮2 已见 A1、A3 → 汇总改口径，3 轮完成
    Note over M,FQ: S1b followUp——停止后注入
    M->>FQ: 同一事件改入 followUp，轮末不取
    Note over R: 轮1–轮3 已见（无），按全量跑完
    R->>FQ: t10 run1 结束才 drain
    FQ->>R: 启动 run2，轮F1 才看见 A1、A3（总轮数 3→5）
```

**开始前你需要知道的 3 件事**

- 同批 3 条来件走同一主任务：A1 改汇总口径、A2 独立问句、A3 补充要求（chapter6.md L156-166）。
- 事件循环每 tick 取事件→更新状态→决策，轮末即安全点，处理中来件在安全点才被看见（chapter6.md L221/L227）。
- 三种处置并存：取消式中止在跑工具并保存进度、队列式等下一安全点、并行式开独立会话（chapter6.md L237/L239/L241）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。22.6–23.5 加 `--experimental-strip-types`。
  - 规格原文写单文件 Python；按平台约定实现为 `main.ts`，机制语义逐条对应规格。
- **默认运行不需要 LLM**：全脚本化，零 API 调用，无网络依赖。
- 仅 `--live` 需要 OpenAI 兼容 `/chat/completions`：默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。不可达、限流或返回不合规时逐事件回退内置规则并标注 `[rule-fallback]`，照常退出 0。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/06-events/main.ts          # 默认：全脚本化，不调 API
node /Users/a/Downloads/agent-book/agent-lab/demos/06-events/main.ts --live   # LLM 三分类路由，失败回退 [rule-fallback]
```

- 无可选参数；总时长 <1 秒（实测 0.08s、退出码 0）。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] 场景：主任务「整理销售数据」3 轮计划（轮1 analyze_data 5tick → 轮2 summarize → 轮3 report）
[2] S1a steering 时间线：t2/t4 A1/A3 进 steering 队列，t3 A2 进并行会话#2
    t5 安全点 drain steering 队列(all) → [A1,A3] 与工具结果一起交给决策        ← [a]
    t6 轮2 已见[A1,A3] → 汇总范围=最近一个月 → summarize                     ← [b]
    run 汇总: 轮数=3 | run数=1 | 会话数=2
    S1b followUp 时间线：轮1–轮3 全部 已见[（无）] → summarize 全量、report 英文 ← [c]
    t10 run1 结束 → drain followUp 队列 → [A1,A3] 启动 follow-up run          ← [d]
    run2: 轮F1 汇总=最近一个月、轮F2 report(中文)；轮数=5 | run数=2 | 会话数=2
    S1 对比表: A1/A3 首次被决策看见 = 轮2（steering）vs 轮F1（followUp）
[3] S2a 强制 cancel：停止信号生效 → analyze_data 中止于 2/5（进度保存）
    t5 轮2 重新确认任务 → re_analyze(共3tick)；轮数=4                        ← [e]
    S2b 强制 queued：A2 经 reply 路由顺带回复，会话数=1
    S2c 强制 parallel：3 个独立会话立即回答，主任务仍 3 轮全量，会话数=4       ← [f]
    S2 对比表: A1 在 cancel 下中止于2/5 → re_analyze 3/3 接替；parallel 下首见列均为 —
[4] 去重检查: 注入 A1-resend dedupe_key=app:msg:A1 → dropped duplicate        ← [g]
demo 完成

# --live 分支（实测网关对 3 条事件返回 HTTP 429）
[rule-fallback] LLM 分类失败（HTTP 429）→ 回退内置规则，时间线标注 queued[rule-fallback]  ← [h]
```

默认输出为确定性脚本产物，无时钟与随机。`--live` 的分类标签取决于本地服务——实测持续限流时逐事件回退、退出码仍 0；LLM 成功时同位置显示 `queued[llm:<理由>]`（成功分支见 `main.ts` 的 `llmClassify`，本次未演示）。

## 观察什么

- 看输出 [a][b][c][d]：同一事件唯一区别是进了哪条队列——steering 在轮末安全点被 drain 并改写本轮决策，followUp 要等主 run 停止后才启动 run2。A1/A3 首次被看见因此从轮2 挪到轮F1（chapter6.md L227/L239）。
- 看输出 [b][d]：汇总口径分叉——S1a 轮2 就按「最近一个月」，S1b 按全量跑完、英文报告被 run2 整个重写。followUp 的代价是产出作废一半，收益是 3 轮主工作不被打断（chapter6.md L239）。
- 看输出 [e]：中止于 2/5——停止信号发出后执行器仍完成当前 tick 才响应，进度保存后由 re_analyze 3/3 接替、多出一轮重新确认（chapter6.md L229/L237）。
- 看输出 [e][f]：run数/会话数/轮数随处置漂移——S1a 1run/2会话/3轮，S1b 2run/2会话/5轮，S2c 1run/4会话/3轮。parallel 用多开会话换即时响应，代价是主任务对 A1/A3 视而不见（对比表首见列全为 `—`）。
- 看输出 [g]：去重按键不按 id——重发事件 id 可以不同，dedupe_key 相同即挡下。用户对话只按客户端消息 ID 去重，两次说"退款"是两条消息（chapter6.md L171）。
- 看输出 [h]：默认走关键词规则表，即轻量级分类的零成本下界；`--live` 才换 LLM——每条新消息调一次模型，费用随消息量增长，真正紧急的消息也得等标签（chapter6.md L245-247/L249）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 队列实现 | 同名 `PendingMessageQueue`（main.ts 逐行对应） | mode=all 时 `peek()` 返回全量切片，否则只取首条（agent.ts:149-180） | 类名是 PendingMessageQueue 而非 Queue；demo 场景用 all 并保留 one-at-a-time 分支 |
| 队列默认 | S1 场景用 all | pi 默认两种队列都是 one-at-a-time（agent.ts:255-256） | 成批或逐条注入是可配策略 |
| 双队列持有 | `sq`/`fq` 两个实例 | Agent 持有 `steeringQueue`/`followUpQueue`（agent.ts:197-198） | 注入时序由队列归属决定 |
| 注入时机 | t5 轮末 drain；t10 run 结束才 drain | steer/followUp 语义注释（agent.ts:307-315）；下次响应前推入 pending（agent-loop.ts:219-226）、每轮末重取（:304）、run 将停续开（:310-317） | "轮间 vs 停止后"两句注释（how-pi-works.md:13、durable/README.md:642-643）的脚本化 |
| 取消 | `abortPending` 标志在 tick 末生效 | `AbortController` 信号贯穿流式请求与工具执行（agent.ts:182-186） | demo 用标志模拟执行器协作取消（chapter6.md L229） |
| 运行时归属 | 单文件模拟事件驱动 harness | pi CLI 本体是同步阻塞对话；事件驱动持久 harness 是独立的 durable 包 | demo 为教学把两者捏进一个脚本 |

边界：S2 的"强制处置"是固定变量对比实验，真实处置应由紧急度路由决定（chapter6.md L245-247）；规格写"t4 中止"与"完成 2/5"互斥，实现取首个 cancel 到件所在 tick 末生效，保留两个关键数字；安全点粒度是脚本设定，真实安全点在"一次生成结束或工具结果补齐后"（chapter6.md L227）；demo 的并行会话是打印的假会话，pi 中是真正的独立会话实例。

出处：书 `ai-agent-book/book/chapter6.md` L156-166、L171、L221、L227、L229、L237、L239、L241、L245-247、L249；`main.ts`（PendingMessageQueue/ROUTE_RULES/llmClassify）；Pi `pi/packages/agent/src/agent.ts:149-180、:182-186、:197-198、:255-256、:307-315`、`pi/packages/agent/src/agent-loop.ts:219-226、:304、:310-317`、`pi/packages/coding-agent/docs/how-pi-works.md:13`、`pi/packages/durable/README.md:642-643`。
