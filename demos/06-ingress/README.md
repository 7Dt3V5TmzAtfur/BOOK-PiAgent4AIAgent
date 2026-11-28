# 06-ingress

接入层统一信封：三种去重键语义、线程内顺序承诺、先写日志后确认。

## 目标是什么

验证书中「接入层：多种来源，一种事件」机制：四个来源适配器（App 长连接 / 企业微信卡片 / 支付 Webhook / Kafka）把各自的原始消息转成同一种信封，运行时按 `dedupe_key` 去重、按 `thread` 承诺线程内顺序，适配器一律**先写接入日志、后确认来源**；同一条 Kafka 事件在两种去重键声明下走出两种去向。

出处：`ai-agent-book/book/chapter6.md` §接入层：多种来源，一种事件（L133-214）——信封字段与示例 L152/L154-174、`dedupe_key` 三种语义 L171、线程内顺序承诺与迟到的旧状态 L178、关联不改写线程 L180、先写日志后确认 L184、接入日志只增不改 L186、三种进度分离 L188-196、四来源退款走查 L208-212、去重的边界 L214。

机制本体为**单文件 Python（仅 stdlib）`main.py`**；`main.ts` 只是 15 行入口垫片（转发执行 main.py），让实验场的标准命令 `node main.ts` 可直接运行同一机制。

## 先做什么

- **python3 ≥ 3.10**（机制本体；本机 **Python 3.14.6** 实测通过）。
- **Node ≥ 23.6** 仅在用 `node main.ts` 入口时需要（直接运行 `.ts` 垫片；本机 **Node v26.4.0** 实测通过）。不用垫片可完全绕开 Node。
- **无需本地 LLM 服务**（needsLLM=false，全程不调用模型，"模型唤醒/模拟"为确定性打印），无需网络。
- 无需安装任何依赖：Python 只用 stdlib（`json/hmac/hashlib/os/sys/time/datetime`）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/06-ingress
node main.ts          # 标准入口（垫片转发）；等价于 python3 main.py
python3 main.py A     # 可选参数：只跑 config-A（B 同理）；缺省跑两档并输出统计对比
```

全自动非交互，实测 0.16s 跑完（远小于 2 分钟）。运行时产物全部写在 demo 目录 `sandbox/` 内：接入日志 `sandbox/ingress_log_config-{A,B}.jsonl`（每次运行清空重放）与原始载荷 `sandbox/<config>/raw/2026-11-23/…`。

## 会得到什么结果

真实运行输出要点（`node main.ts` 实测摘录）：

- `[1] 构建接入层`：四个适配器 verify → build_envelope → deliver；`DEDUPE_CONFIG = {"config-A": webhook/kafka=业务幂等键, "config-B": webhook=投递 ID, kafka=分区与位点}`。
- `[2] config-A` 逐条打印 7 条消息（信封 JSON + 日志行号 + ack 时间 + 去重结果）：
  - 消息① `app_chat` 信封与书 L156-166 示例同构（`dedupe_key=app:msg:msg_1029`、`thread=app:conv:conv_88`、`reply={"via":"app_chat",...}`），`written → 接入日志 L1` 先于 `acked → 客户端回执`；路由创建 `task_refund_12345` 并订阅对话线程。
  - 消息② 重发同 msg_1029 → `去重结果：重复（命中 seen-set，不写日志）`，仍 ack 回执；消息③「算了，换货吧」是**另一条消息**（`dedupe_key=app:msg:msg_1030`）正常进日志——线程处理行打出 `上一条「这个订单我想退款」→ 本条「算了，换货吧」按到达顺序处理，未颠倒`。
  - 消息④ wecom 卡片点击进日志 L3；运行时按卡片标识补上关联对象、任务状态 → REFUND_REQUESTED。
  - 消息⑤ webhook d1「退款成功」进日志 L4，任务状态 → REFUND_CONFIRMED，随后**顾客通知行**：`取步骤 1 对话线程信封的 reply={"via":"app_chat","target":"app:conv:conv_88"}，经 App 出站适配器通知顾客`；消息⑥ 同投递 ID 重发被去重。
  - 消息⑦ Kafka「订单已退款」`dedupe_key=biz:refund:RF-9012:REFUND_SUCCESS` 与⑤撞键 → **接入时被挡下**（未写日志，仍提交位点）；因此 config-A 摘要的线程视图只有 3 条线程（四线程完整视图见 config-B，详见「观察什么」）。
- `[3] config-B` 重放同 7 条：⑤⑦ 的 `dedupe_key` 分别变成 `webhook:delivery:d1`、`kafka:orders:p3@1042`，⑥ 被投递 ID 挡下、⑦ **进日志 L5**，随后两行判定：`判定 1（chapter6.md:178 迟到旧状态）：occurred_at=14:05:29.5 早于已处理同名状态事件 REFUND_SUCCESS@14:05:30 → 只记轨迹，不改任务状态`、`判定 2（chapter6.md:211）：任务里退款已确认 → 只记入轨迹，不唤醒模型`。
- `[4] 自检`：坏 HMAC 签名的 webhook 与坏令牌的 app 消息被拒收（`不写日志、不 ack`），自检日志行数=0。
- `[5] 统计对比`：config-A `入日志=4 被去重=3 只记轨迹=0`，config-B `入日志=5 被去重=2 只记轨迹=1`；随后打印两份接入日志 JSONL 全文（L1..Ln，字段与书 L156-166 同构，webhook/kafka 行 `reply: null`）。结尾 `demo 完成`。
- 重跑输出除 ack 时间戳（真实时钟）外逐字节一致（已用 `diff` 验证两次运行，差异仅 14 行 ack 时间）。

## 观察什么

- **同一条 Kafka 事件两种去向**（核心对比项，chapter6.md:211/214）：⑦ 在 config-A 被业务幂等键挡在接入时、在 config-B 进日志后由运行时兜底（只记轨迹）。去重的边界由此显形：**能挡住哪些重复，取决于适配器声明了什么去重键；没挡住的，靠任务状态判断**。
- **written→acked 的先后**（chapter6.md:184）：每条消息先出现 `written → 接入日志 Ln` 再出现 `acked`，ack 时间为真实时钟。对照书中权衡：飞书 3 秒/企微 5 秒时限内不确认就会被重新推送——等模型处理完再确认，一次稍长的调用就会招来重复投递。
- **三种去重键语义对照**（chapter6.md:171）：② 同客户端消息 ID 被挡 vs ①③ 两条退款相关消息都进日志（用户对话相反：顾客两次说"退款"是两条消息）；webhook ⑥ 在 config-A 靠**业务幂等键**挡下、在 config-B 靠**投递 ID** 挡下——"第二次回调被去重"这一表象背后是两种机制，看 `语义=` 字段即可分辨。业务幂等键的代价：payload 状态不同的合法回调（如"退款失败"）不会被误挡（键含状态），但同一状态重放的业务事件也不会再进日志。
- **线程内顺序承诺**（chapter6.md:178/180）：`app:conv:conv_88` 内"退款→换货"未颠倒；**"四来源四线程"的完整视图只出现在 config-B 摘要**（`app:conv:conv_88=[#1① #2③] / wecom:card:card_301=[#3④] / payment:refund:RF-9012=[#4⑤] / kafka:orders:key=order:12345=[#5⑦]`，到达序全局交错 #1…#5 而线程内不乱）；**config-A 摘要的线程视图实际只有 3 条线程**（`app:conv:conv_88=[#1① #2③] / wecom:card:card_301=[#3④] / payment:refund:RF-9012=[#4⑤]`，#1…#4）——⑦ Kafka 事件在接入层被业务幂等键挡下、从未建线程，这是"被挡下"在分派侧的可见后果。留意：该行开头的固定文案「四来源四线程」由 main.py:185 硬编码打印，config-A 下与实际列出的 3 条线程不符（本次审读只改文档不改代码，读 config-A 输出时以实际列出的线程为准）——合并成一条线程的代价书中明说不小，关联关系走 `correlation` 另设字段。
- **迟到的旧状态**（chapter6.md:178）：⑦ 的 `occurred_at` 早于已处理的同名状态事件 → 只记轨迹。注意对应关系：书 L178 的例子是"退款成功"之后才到的"退款处理中"；本 demo 用 ⑦ Kafka"订单已退款"（occurred_at 早于⑤ 0.5 秒的同一状态旧快照）行使**同一判定**——判定逻辑按"同名状态事件 + occurred_at 比较"实现（main.py `_process_status`），真来一条"退款处理中"也会被判定 2（任务里退款已确认）压成只记轨迹。
- **reply 字段的空与不空**（chapter6.md:173/212）：⑤⑦ 信封 `reply: null`（回调与 Kafka 没有回复路径），顾客通知仍能发出——运行时取的是**步骤 1 对话线程信封的 reply**，这就是"来源保留能力差异"的含义。
- **seen-set 的边界**（chapter6.md:186）：demo 的 seen-set 在内存里，重放靠进程重启自然清空；真实系统以 Kafka 作接入日志时不能按应用给的键拒绝写入，需另设唯一约束存储或消费端按去重键过滤——所以 config-B 的"进日志 + 运行时兜底"不是缺陷而是工程常态。
- **verify 不是摆设**（chapter6.md:170）：`[4]` 自检里坏签名/坏令牌的消息在信封构造之前就被拒收（`不写日志、不 ack`）；`source.verified` 由适配器依据签名、令牌判断，"正文里的自我介绍不算"。

## 学习到了什么

**机制**：接入层把"到达方式、去重依据、有序范围、确认方式、回复路径"各不相同的四类来源收敛为一种信封 + 一条只增不改的接入日志（chapter6.md:141-148 表、L184/186）。适配器只做三件事：verify（未验证拒收，L170）、build_envelope（只记录到达时就能确定的事实，L152）、deliver（先 append 日志后 ack，L184）。去重键是适配器的**声明**：声明投递 ID/消息 ID/分区位点挡传输层重投，声明业务幂等键（退款单号+状态）挡业务重复，用户对话只按客户端消息 ID（L171 三种语义）。运行时把进度分三家保管：来源进度（适配器）、分派进度（路由）、任务状态（运行时）（L188-196），线程内承诺顺序、跨线程可交错，乱序来源靠 occurred_at 识别迟到的旧状态（L178）。

**权衡**：config-A（业务幂等键）把重复挡在最早的位置——不进日志、不惊动运行时，但要求载荷里有可信的幂等字段，且键的粒度由适配器一次定死；config-B（投递 ID/位点）只挡传输层重投，业务重复必然穿透到运行时，靠任务状态兜底成"只记轨迹不唤醒模型"——多写一行日志，换来适配器对业务语义零依赖。同构的另一对权衡：先写日志后确认（L184）用"至少一次进日志 + 去重键挡重投"换确认时延与处理时延解耦；线程不合并（L180）用 correlation 的间接层换分区键稳定与线程独立并行。

**边界**：去重挡不挡得住取决于声明（L214），没有万能键——本 demo 里 config-A 甚至把 webhook 自己的重投也改由业务键挡下，一旦回调载荷状态变化就不再被视为同一次投递；occurred_at 依赖来源时钟可信；内存 seen-set 不抗重启，工业实现要落到唯一约束存储（L186）。demo 的"模型唤醒"是确定性打印，真实系统里"只记轨迹不唤醒模型"是路由/时效/合并规则（L200-204）的输出，而非硬编码。

**Pi 对照**：同一原则在 pi 的 durable harness 里是"先落盘、后示人"——`pi/packages/durable/README.md:5` "Conversations, model turns, tool calls, and your own state are committed to storage before anything is shown. If the process dies mid-turn, reopening the storage picks the work up where it stopped; a model request it died during counts as a failed attempt and is retried"，即确认（向用户展示/继续推进）之前事件已进持久日志，崩溃后的重试对应本 demo 的"每个事件至少进入接入日志一次"。接入去重在 pi 里按提交方给的幂等标识做：`pi/packages/durable/README.md:129-136` "A retried submission with the same `requestId` returns the existing submission instead of submitting twice"（重启后同 ID 仍命中），与本 demo 的 seen-set 按 `dedupe_key` 命中同构——差别是 pi 的键由 submit API 的调用方声明，demo 的键由来源适配器按渠道语义构造。任务状态侧，`pi/packages/durable/src/harness/scheduler.ts:290-316` 的 TaskScheduler 用 `#live` 镜像"every committed non-terminal task record"，并保证 "every task transition is decided and written by one callback serialized on the Session line"、决策区域只读已发布的提交——任务状态永远从已落盘的记录派生（先写后读），对应 demo 里 `states_seen`/`trajectory` 只在事件进日志后才更新；差异是 pi 的调度器面向任务/会话所有权树与崩溃恢复，demo 面向接入层四来源的分道汇集，且 pi 没有为"渠道去重键语义"建模（它的来源是 submission/定时器/工具结果，而非 webhook 与 Kafka）。
