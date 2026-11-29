# 06-recovery —— 三种进度分离与三类崩溃故障：去重、重读、回执核实重发（第 6 章）

## 30 秒版本

**定理**：三种进度分家保管；崩溃后重放只重建分派进度，重复靠键与核实吸收。

```mermaid
flowchart TB
    A["事件到达"] --> B["先写接入日志（只增不改）"]
    B --> C["来源进度：句柄与投递 ID"]
    B --> D["分派进度：可由日志重放重建"]
    B --> E["任务状态：call_id 登记、渠道回执"]
    F["崩溃点：日志已写，来源未确认或回执未记"] --> G["重启：重新加载 6 个状态文件"]
    G --> H["重放：只重建分派进度，前后 hash 一致"]
    H --> I["重投/重读 → 去重键挡下"]
    H --> J["回执核实：查记录 / 渠道幂等键 / 都没有则待人工"]
```

**开始前你需要知道的 3 件事**

- 适配器一律先写接入日志、后确认来源；等处理完再确认会招来重复投递（chapter6.md L184）。
- 三种进度：来源进度、分派进度、任务状态；重放只重建分派进度（chapter6.md L190-196）。
- 回执铁律：发送意图与幂等键先于发送落盘，重启先核实实际状态再决定重发（chapter6.md L259）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本机 v26.4.0 实测）；22.6–23.5 加 `--experimental-strip-types`。erasable TS，只用内置模块 node:fs/crypto/path。
- **无需本地 LLM 服务与网络**：全程确定性，零 API 调用、零第三方依赖。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/06-recovery/main.ts
```

- 无可选参数，约半秒跑完。状态落在 `sandbox/state/` 下 6 个文件（接入日志/队列/分派/任务/已发送/渠道），每次清空重建、可反复重跑——即书中本地文件模拟 SQS/邮箱 的形态（chapter6.md:281）。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[2] F1 重复投递：同一投递 ID whv_9f2c 第 2 次 → 去重键命中
    → 不写事件、记录 dedupe_blocked、仍返回 2xx
    验收: 日志中该投递的事件数=1（应为 1）→ ✓                          ← [a]
[3] F2 确认前崩溃：!! CrashError：日志已写(evt_q1)、SQS m_1 未删除
    ↻ 重启：重载 6 个状态文件 → 重放重建分派进度 → 补分派 evt_q1        ← [b]
    逻辑时钟 +31000ms 越过可见性超时 → SQS 第 2 次投递（新句柄 rh#m_1#2）
    → 去重键挡下 reread_blocked；验收: 该消息事件数=1 → ✓               ← [c]
[5] F3 回执前崩溃：三条回复已发出、渠道回执未记录
    ob-1 email：查 sent_log 已发出 → 不重发                             ← [d]
    ob-2 app_chat：重发携幂等键 → 渠道命中原消息 → 未产生新发送          ← [e]
    ob-3 sms：无幂等键、无法查询 → needs_human（不盲目重发）
    验收三项全 ✓（渠道侧短信计数仍=1）                                  ← [f]
[7] 结果归属：tool.result{call_id: call_77} → 按崩溃前调用登记归属 T-6
    → 决策继续：对账通过，任务完成 → ✓                                  ← [g]
[8] 三种进度快照: 6 个事件已分派、6 个任务（sms=needs_human，其余 done）
[9] 重放演示：清空分派进度重放 → queue/task 状态 hash 前后字节不变
    分派进度重建 6 条，与重放前一致 ✓                                   ← [h]
demo 完成
```

输出为确定性脚本产物（逻辑时钟、固定崩溃点、状态文件清空重建），重跑一致。

## 观察什么

- 看输出 [a][c]：两次重复（重投/重读）都被去重键挡下且事件数=1——确认时机决定重复面，窗口越宽重复越多（chapter6.md L184）。
- 看输出 [c]：去重键分层——F1 用投递 ID 挡传输重投、F2 用 SQS 消息 ID 挡确认缺失的重读；挡得住什么取决于声明（chapter6.md L171/L214）。
- 看输出 [b][h]：三种进度各自吸收故障——句柄更换只进来源进度，重放只重建分派进度（hash 对比），needs_human 只写任务状态。对照反模式"把位点当任务进度"（chapter6.md L190-196）。
- 看输出 [d][e][f]：三渠道恢复能力递减——email 可查发送记录、app 有幂等键、sms 两样皆无只能待人工；`receipt_status` 就是"敢不敢自动重发"的答案（chapter6.md L277/L281）。
- 看输出 [g]：崩溃窗口前落盘的东西决定恢复路径——call_77 的调用登记先于等待落盘，结果才能跨崩溃归属原任务（chapter6.md L355）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 先落盘 | 6 个状态文件、日志先写后确认 | 先提交后展示，崩溃重开存储续跑（durable/README.md:5） | 同一原则，pi 由存储层保证 |
| 崩溃续跑 | restart() 重载+重放、补分派/补回执 | resume() 续接未竟工作，被崩溃打断的保持 pending（durable/README.md:115-127） | demo 从日志推导，pi 从存储恢复 |
| 重复处置 | 核实优先：查记录/幂等键/待人工 | 失败尝试计数重试；被取过的 deferred 响应再轮询而非再请求（durable/README.md:265） | pi 另有 restartLimit 防崩溃循环，demo 无此层 |
| 意图先行 | outbox 发送意图先于发送落盘 | 工具意图先于 execute() 提交，声明 replay-safe 才重跑（durable/README.md:336） | sms 因无核实手段不自动重跑，同一取舍 |
| 进度最小单元 | 任务表 status/pending_calls | Checkpoint = {phase, attempt?}（scheduler.ts:74） | "处理到哪一步"的最小持久化单元 |
| 启动对账 | 重启后 outbox 逐条核实 | wake() 在 open 时 reconcile、finalize held outcomes（scheduler.ts:570-573） | 工业实现用真崩溃、SQLite/JSONL 与重试上限 |

边界：demo 的"重启"是同进程重新加载文件+从日志重放（CrashError 注入），不是真子进程终止——书中配套由父进程终止子进程（chapter6.md L281）；可见性超时用逻辑时钟推进模拟；崩溃点确定性注入，未覆盖"处理中途留下半截状态"，真实系统需安全点机制（chapter6.md L227）。

出处：书 `ai-agent-book/book/chapter6.md` L171、L184、L190-196、L214、L227、L259、L275-281、L355；Pi `pi/packages/durable/README.md:5、:115-127、:265、:336`、`pi/packages/durable/src/harness/scheduler.ts:74、:570-573`。
