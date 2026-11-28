# 06-recovery

三种进度分离与三类崩溃故障：去重、重读、回执核实重发（第 6 章）。

## 目标是什么

验证书中「确认时机与进度分离」与「从邮件事件建立基本循环」的崩溃恢复机制：适配器一律**先写接入日志、后确认来源**（chapter6.md:184），系统**分开保存三种进度**——来源进度/分派进度/任务状态（chapter6.md:190-194），**重放只重建分派进度**（chapter6.md:196）；注入三类故障——重复投递、确认前崩溃、回执前崩溃（chapter6.md:275-277），逐项打出 chapter6.md:279 要求的验收行；另验证**延迟 tool.result 携带原 call_id 归属原任务、数据到达后继续决策**（chapter6.md:355）。
出处：ai-agent-book/book/chapter6.md:184、:190-196、:259、:275-281、:355。

## 先做什么

- Node ≥ 20.11（入口垫片 `main.ts` 用 `import.meta.dirname`，本机验证环境 Node v26.4.0）。
- Python 3.8+（机制本体 `main.py` 仅用 stdlib：`json`/`os`/`hashlib`/`datetime`；本机验证环境 Python 3.14.6）。
- **不需要本地 LLM 服务**：本 demo 全程确定性、无 API（`needsLLM=false`），也无任何第三方依赖。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/06-recovery/main.ts
# 等价：python3 /Users/a/Downloads/agent-book/agent-lab/demos/06-recovery/main.py
```

`main.ts` 是入口垫片（规格指定机制本体为单文件 Python，照 chapter6.md:281 的 `python multisource_demo.py` 形态；`node main.ts` 转发给 `python3 main.py`），无可选参数。运行约 1 秒；全部状态落在 demo 目录 `sandbox/state/` 下 6 个文件（ingress_log.jsonl / queue_state.json / dispatch_state.json / task_state.json / sent_log.jsonl / channel_state.json），每次运行先清空重建，可反复重跑。

## 会得到什么结果

真实运行输出要点（步骤 [1]–[9]，结尾 `demo 完成`，退出码 0）：

- **[2] F1 重复投递**：webhook 以同一投递 ID `whv_9f2c` 投递两次 → `第 2 次投递 delivery=whv_9f2c → 去重键命中 → 不写事件、记录 dedupe_blocked → 仍返回 2xx` → 验收行：`日志中该投递的事件数=1（应为 1）→ ✓`。
- **[3] F2 确认前崩溃**：`!! CrashError： F2 crashpoint：接入日志已写(evt_q1)、SQS 消息 m_1 未删除（来源未确认）——进程终止` → `↻ 重启(F2)：重新加载 6 个状态文件；从接入日志重放 → 分派进度重建 1 条，另有 1 条已入日志但未分派：evt_q1 → 运行时补分派` → 逻辑时钟推进 31000ms 越过可见性超时 → `SQS 再次读取：m_1 第 2 次投递，新接收句柄 rh#m_1#2（旧句柄 rh#m_1#1 已随崩溃失效）` → 去重键挡下并记录 `reread_blocked` → 验收行：`日志中该消息的事件数=1（应为 1）→ ✓`。
- **[5]–[6] F3 回执前崩溃**：`!! CrashError： F3 crashpoint：三条回复已发出（email=smtp-0001 / app_chat=app_msg_1 / sms 第 1 条）、渠道回执未记录` → 重启重放 → 逐条核实：`ob-1 [email] → confirmed；查已发送记录 sent_log 核实：smtp-0001 已发出 → 不重发`；`ob-2 [app_chat] → confirmed；携幂等键 … 重发尝试 → 渠道幂等键命中原消息 app_msg_1 → 未产生新发送`；`ob-3 [sms] → needs_human；…无幂等键、无法查询已发送 → …标待人工确认（不盲目重发）` → 验收行三项全 `✓`（渠道侧短信计数仍=1，证明未重发）。
- **[7] 结果归属**：`延迟结果 tool.result{call_id: call_77, refund_status: completed} → 按任务状态里崩溃前已落盘的调用登记归属到 T-6（重放不改动任务状态，故映射不丢）→ 决策继续：对账通过，任务完成 → ✓`。
- **[8] 三种进度最终快照**：6 个事件已分派、6 个任务（2 个状态型任务 done、email/app 回执核实后 done、sms 任务 `needs_human`、对账任务经 tool.result 续完 done）。
- **[9] 重放演示**：`重放前 hash(queue_state.json)=90f7ea5280 hash(task_state.json)=f805a08e7f` → 清空分派进度重放 → `重放后 …字节不变 ✓；分派进度重建 6 条、待分派 0 条，与重放前内容一致 ✓`。

## 观察什么

- **确认时机决定重复面**：F2/F3 的崩溃都落在「已写日志/已发出」与「已确认/已记回执」之间的窗口里。窗口越宽（比如等 Agent 处理完才确认来源），重复越多——这正是 chapter6.md:184「等处理完再确认，一次稍长的模型调用就会招来重复投递」的权衡。
- **三种进度各自吸收哪类故障**（chapter6.md:190-194）：F2 的句柄更换与 `deliver_count=2` 只体现在**来源进度**；重放只重建**分派进度**（[9] 的 hash 对比）；`needs_human` 只写进**任务状态**。对照反模式「把位点当作任务进度」——那样重放日志时已发出的回复会再发一次（chapter6.md:196）。
- **三个渠道的恢复能力递减**（chapter6.md:277/281）：email 能查已发送记录 → 核实后不重发；app_chat 有幂等键 → 渠道挡住重发；sms 两样都没有 → 只能标待人工确认。盯住 outbox 三行的 `receipt_status` 差异——它就是「重启后敢不敢自动重发」的答案。
- **去重键的层级**：F1 的去重键是投递 ID（挡传输层重投），F2 的是 SQS 消息 ID（挡确认缺失导致的重读）；能挡住哪些重复取决于适配器声明了什么去重键（chapter6.md:171/214）。
- **崩溃窗口前落盘的东西决定恢复路径**：outbox 的发送意图+幂等键先于发送落盘（chapter6.md:196/259 回执铁律），重启才能「先核实实际状态，再决定是否重发」；`call_77` 的调用登记先于等待落盘，结果才能跨崩溃归属（chapter6.md:355）。

## 学习到了什么

- **机制**：at-least-once 投递 + 去重键 = 接入层幂等（chapter6.md:184）；三种进度分离让重放安全——分派进度可完全由日志重建，因此敢于清掉重放（chapter6.md:190-196）；outbox + 回执核实把「发出但无回执」变成可恢复状态：能查就核实、有幂等键就靠渠道挡、两样都没有宁可待人工也不盲目重发（chapter6.md:259/277）；结果归属靠崩溃前落盘的 call_id 登记（chapter6.md:355）。
- **权衡**：确认越早（写日志即确认）重复面越小、但日志里会暂存未处理事件；核实优先于重发，代价是每个渠道要提供「查实际状态」或「幂等键」之一，否则只能把不确定性留给人。
- **边界**：demo 的「重启」是同进程重新加载文件+从日志重放（CrashError 注入），不是真子进程终止——书中配套由父进程在指定位置终止子进程（chapter6.md:281）；可见性超时用逻辑时钟推进模拟；渠道侧状态（sent_log、App 幂等表）是本地模拟件。崩溃点为确定性注入，未覆盖「处理中途崩溃留下半截状态」一类，真实系统需要安全点机制（chapter6.md:227）。
- **Pi 对照**：pi/packages/durable/README.md:5 —— 持久化 Harness「先提交后展示，进程死在回合中途时重开存储即从停下的地方续跑」，对应本 demo 的「状态先落盘再推进」；README.md:115-127 —— `resume()` 继续上次进程留下的未竟工作、被崩溃打断的工作保持 pending，对应 `restart()` 重载+重放后的补分派/补回执；README.md:265 —— 崩溃期间的模型请求按失败尝试计数重试、**被取过的 deferred 响应「再轮询而不是再请求」**，与本 demo F3「核实优先于重发」同构，且工业实现有 `restartLimit` 防崩溃循环，demo 无此层；README.md:336 —— 工具调用的**意图先于 `execute()` 提交**，进程死后仅在声明 `replay:"safe"` 时重跑，对应 outbox「发送前先记意图」与 sms 渠道因无核实手段而不自动重跑；src/harness/scheduler.ts:74 —— `Checkpoint = { phase, attempt? }` 即任务状态里「处理到哪一步」的最小持久化单元，对应本 demo 任务表中的 `status`/`pending_calls` 字段；scheduler.ts:570-573 —— `wake()` 在 open 时做 reconcile「finalizes held outcomes」，对应本 demo 重启后的 outbox 逐条核实。差异：工业实现用 SQLite/JSONL 存储、真进程崩溃与重试上限，demo 用 6 个本地 JSON/JSONL 文件、进程内 CrashError 与确定性脚本决策——机制同构，规模与覆盖面不同。
