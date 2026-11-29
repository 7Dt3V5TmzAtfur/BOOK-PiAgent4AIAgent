# 06-ingress —— 接入层统一信封：三种去重键语义、先写日志后 ack（第 6 章 demo）

## 30 秒版本

**定理**：多来源收敛为一种信封；挡不挡得住重复，取决于声明了什么去重键。

```mermaid
flowchart TB
    A["App 长连接 / 企微卡片 / Webhook / Kafka"] --> B["适配器：verify → build_envelope"]
    B --> C["统一信封：dedupe_key + thread + reply"]
    C --> D{"声明键命中 seen-set？"}
    D -- "命中" --> E["挡下：不写日志，仍 ack 来源"]
    D -- "未命中" --> F["先写接入日志（只增不改）"]
    F --> G["按 thread 分组，线程内承诺顺序"]
    G --> H["后 ack 来源，任务按 thread 订阅"]
```

**开始前你需要知道的 3 件事**

- 去重键是适配器的声明：同一 Kafka 事件在 config-A（业务幂等键）被挡在接入时、在 config-B（分区位点）进日志后由运行时兜底（chapter6.md L171/L214）。
- 每条消息先写接入日志、后确认来源；等模型处理完再确认，一次稍长的调用就会招来重复投递（chapter6.md L184）。
- 运行时把进度分三家保管：来源进度、分派进度、任务状态；乱序来源靠 occurred_at 识别迟到的旧状态（chapter6.md L178/L188-196）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本机 v26.4.0 实测通过）；22.6–23.5 加 `--experimental-strip-types`。
- **无需本地 LLM 服务与网络**：全程确定性，"模型唤醒"为确定性打印。
- 无需安装任何依赖：只用 Node 内置模块（node:crypto/fs/path）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/06-ingress
node main.ts      # 缺省跑 config-A、config-B 两档并输出统计对比
node main.ts A    # 可选参数：只跑 config-A（B 同理）；未知参数退出码 2
```

- 全自动非交互，实测约 0.4s 跑完。运行时产物全在 `sandbox/`：接入日志 `ingress_log_config-{A,B}.jsonl`（每次运行清空重放）与 `<config>/raw/` 原始载荷。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[2] config-A 逐条 7 条消息（信封 JSON + 日志行号 + ack 时间 + 去重结果）
    ① app_chat 信封（dedupe_key=app:msg:msg_1029、thread=app:conv:conv_88）
       与书 L156-166 示例同构；written → 接入日志 L1，之后 acked → 客户端回执 ← [a]
       路由创建 task_refund_12345 并订阅对话线程
    ② 重发同 msg_1029 → 去重：命中 seen-set，不写日志，仍 ack             ← [b]
    ③「算了，换货吧」是另一条消息 msg_1030 → 正常进日志
       线程处理行：退款 → 换货按到达顺序处理，未颠倒                      ← [c]
    ④ wecom 卡片点击 → 日志 L3，按卡片标识补关联对象，任务 → REFUND_REQUESTED
    ⑤ webhook d1「退款成功」→ 日志 L4，任务 REFUND_CONFIRMED
       顾客通知取步骤 1 对话线程信封的 reply={"via":"app_chat",…}         ← [d]
    ⑦ Kafka「订单已退款」与⑤撞业务键 → 接入时被挡下（未写日志，仍提交位点） ← [e]
[3] config-B 重放同 7 条：⑤⑦ 键改为 webhook:delivery:d1、kafka:orders:p3@1042
    ⑥ 被投递 ID 挡下；⑦ 进日志 L5
       运行时判定 1：occurred_at 早于已处理同名状态 → 只记轨迹
       运行时判定 2：任务里退款已确认 → 只记轨迹，不唤醒模型               ← [f]
[4] 自检：坏 HMAC 与坏令牌拒收（不写日志、不 ack），自检日志行数=0         ← [g]
[5] 统计对比: config-A 入日志=4 被去重=3 只记轨迹=0
              config-B 入日志=5 被去重=2 只记轨迹=1                      ← [h]
demo 完成
```

重跑输出除 ack 时间戳逐次不同（真实时钟）外逐字节一致，已用 `diff` 验证两次运行、差异仅 14 行 ack 时间。

## 观察什么

- 看输出 [e][f]：同一 Kafka 事件两种去向——config-A 挡在接入时、config-B 进日志后由运行时兜底。能挡住哪些重复取决于声明了什么键；没挡住的靠任务状态判断（chapter6.md L211/L214）。
- 看输出 [a]：每条先 `written → 接入日志 Ln` 再 `acked`。确认时限（飞书 3 秒/企微 5 秒）内不回就会被重新推送，先写后确认把处理时延与确认时延解耦（chapter6.md L184）。
- 看输出 [b][c]：②同消息 ID 挡下、①③都进日志——用户对话只按客户端消息 ID 去重，两次说"退款"是两条消息（chapter6.md L171）。
- 看输出 [d]：⑤⑦ 信封 `reply: null`，顾客通知仍能发出——运行时取的是步骤 1 对话线程信封的 reply，这就是来源能力差异（chapter6.md L173/L212）。
- 看输出 [f]：迟到的旧状态按"同名状态事件 + occurred_at 比较"判定——书例是退款成功后才到的"退款处理中"，demo 用同一状态旧快照行使同一判定（chapter6.md L178）。
- 看输出 [g]：verify 在信封构造前拒收坏签名与坏令牌——`source.verified` 由适配器依据签名、令牌判断，正文里的自我介绍不算（chapter6.md L170）。
- 看输出 [h]：config-A 摘要只有 3 条线程——⑦从未建线程，这是"被挡下"在分派侧的可见后果；完整四线程视图只在 config-B（chapter6.md L180）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 先落盘 | 日志 append 先于 ack | 先提交存储再示人，崩溃后重开存储续跑（durable/README.md:5） | 同一"先落盘"原则，场景从会话换成接入 |
| 去重键 | 适配器声明键 + 内存 seen-set | 重试提交同 requestId 返回已有提交（durable/README.md:129-136） | pi 的键由 submit 调用方声明，demo 的键按渠道语义构造 |
| 状态派生 | 事件进日志后才更新 states_seen/trajectory | TaskScheduler 以 #live 镜像已提交记录、决策由单回调串行写出（scheduler.ts:290-316） | 任务状态永远从已落盘记录派生（先写后读） |
| 键语义覆盖 | 消息 ID/投递 ID/业务幂等键三档 | pi 未为渠道去重键建模，来源是 submission/定时器/工具结果 | pi 的输入面不含 webhook 与 Kafka |

边界：内存 seen-set 不抗重启，真实系统以 Kafka 作接入日志时需另设唯一约束存储或消费端按键过滤（chapter6.md L186）；occurred_at 依赖来源时钟可信（L178）；config-B 的"进日志 + 运行时兜底"不是缺陷而是工程常态。固定文案「四来源四线程」由 `main.ts` 的 `printSummary` 硬编码，config-A 下与实际列出的 3 条线程不符——本次审读只改文档不改代码，读 config-A 输出以实际线程为准。

出处：书 `ai-agent-book/book/chapter6.md` §接入层 L133-214（信封 L152/L156-166、verify L170、三种键 L171、reply L173、迟到旧状态 L178、关联不改写线程 L180、先写后确认 L184、日志只增不改 L186、三种进度 L188-196、走查 L208-212、判定 L211、边界 L214）；Pi `pi/packages/durable/README.md:5、:129-136`、`pi/packages/durable/src/harness/scheduler.ts:290-316`。
