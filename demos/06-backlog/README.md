# 06-backlog —— 分派前消化积压：时效、合并、背压与逐项呈现（第 6 章 demo）

## 30 秒版本

**定理**：轨迹记录全部 20 条，唤醒模型的批次只收消化后的 9 条。

```mermaid
flowchart TB
    A["积压 20 条：拉取 10 + 推送 10"] --> B["step1 时效：过期 3 条只记轨迹"]
    B --> C["step2 合并：状态型按 correlation 只留最新"]
    C --> D["状态型 10 条压成 2 条，中间值留日志"]
    C --> E["消息型 7 条成批保留"]
    D --> F["批次 9 项：状态栏逐项呈现 k/9"]
    E --> F
    F --> G["三态：完成 7 / 等待 1 / 需澄清 1"]
    G --> H["未解决 2 项带原编号进下一轮"]
    A --> I["step3 背压：pull 调速留来源，push 积压进日志"]
```

**开始前你需要知道的 3 件事**

- 消化三步按序生效：时效只记轨迹、状态型按 correlation 只留最新、消息型成批保留（chapter6.md L200/L202/L203）。
- 背压看 transport：拉取型放慢拉取让积压留在来源，推送型积压转接入日志交给前两步消化（chapter6.md L204）。
- 呈现防"只回应最后一条"：状态栏 [未处理事件 k/N] + 批次摘要 + 未解决项进下一轮（chapter6.md L312/L314-318/L321）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本机 v26.4.0 实测通过）；22.6–23.5 加 `--experimental-strip-types`。
- **无需本地 LLM 服务与网络**："呈现给模型的批次"与"逐项决策"均为确定性打印。
- 无需安装任何依赖：无 import、无第三方包，纯 stdout。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/06-backlog
node main.ts    # 场景固定：线程 app:conv:conv_88 在 10 tick 内到达 20 个事件
```

- 无可选参数；实测 0.35s 跑完。无文件产物（接入日志/轨迹/批次均为内存对象），因此也不需要 sandbox 目录。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] NOW=2026-11-23T14:10:00+08:00 ｜ kafka_orders=pull（拉取间隔 2 tick）
    payment_callback / app_chat / sms_gateway = push ｜ 阈值=8
[2] tick2: kafka_orders 积压 10 > 8 → 拉取间隔 2→4
    backpressure: pulled slower, backlog stays at source               ← [a]
    tick6 一次拉取 10 条进日志；推送型 10 条逐条写日志并确认 → 共 20 条
[4] step1 时效: 3 条过期（报价 ev-q1/ev-q2、验证码 ev-c1）→ 只记轨迹      ← [b]
[5] step2 合并: order:12345（8 条）只留最新 ev-o6，中间值留日志
    含迟到旧状态 ev-o7 14:03:10、ev-o8 14:02:20；payment:9001 留 ev-p2
    消息型 7 条全部成批 → 批次 = 9 项                                   ← [c]
[6] step3 背压: pull 型打印 pulled slower；push 型 ×3 打印
    backpressure: backlog stays in ingress log                         ← [d]
[7] 批次呈现: [未处理事件 1/9]…[9/9]（2 状态 + 7 消息）
    摘要行「10 条状态合并为 2 条、7 条消息成批、3 条过期只记轨迹」        ← [e]
[8] 逐项状态表: 完成×7 ｜ 等待×1（ev-m4 加急审核仍在后台）
    ｜ 需澄清×1（ev-m6 缺发票抬头与税号）                               ← [f]
[9] 下一轮保留项: ev-m4[6/9] 与 ev-m6[8/9] 连同原编号保留，已解决 7 项不再进入
demo 完成
```

重跑输出逐字节一致，已用 `diff` 验证两次运行（NOW 为固定常量、全内存计算）。

## 观察什么

- 看输出 [b][c][e]：计数链 20 → 17 → 2+7 → 9 与摘要行逐一对应。状态型中间值留日志不消失，只是不再唤醒模型（chapter6.md L200/L203）。
- 看输出 [c]：合并键是 correlation 不是线程——order:12345 与 payment:9001 各自留最新、互不顶掉。同一条线程可同时挂多个业务对象（chapter6.md L180/L203）。
- 看输出 [c]：ev-o7/ev-o8 是迟到的旧状态——按到达序取最新会把"审核中"当现状，"最新"必须按 occurred_at 判定（chapter6.md L178/L203）。
- 看输出 [a][d]：两类积压位置——pull 型留来源（日志此期间收不到），push 型进日志只能靠消化规则。同一句"积压"落在哪一侧决定谁来消化（chapter6.md L204）。
- 看输出 [a]：调速是边沿触发——tick6 积压仍 10>8 但不再次翻倍间隔，否则水平触发会让队列永远排不空；真实系统还要考虑来源保留窗口与批量上限。
- 看输出 [b]：只有报价与验证码填 `expires_at`，订单/消息为 `——`；把 NOW 常量改到 14:02 前后再跑，过期数 0/1/3 随之变化（chapter6.md L174/L202）。
- 看输出 [e][f]：状态栏让 ev-m4 的加急诉求独立可见——不逐项列出它会被"只回应最后一条"静默吞掉；未解决 2 项带原编号进下一轮（chapter6.md L312/L314-318/L321）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 消息成批 | 消息型 7 条一次进批次 | `PendingMessageQueue.peek()/drain()`：mode=all 一次全放，否则只取首条（agent.ts:165-175） | 成批与逐轮都是策略，pi 做成队列开关 |
| 成批的用户面 | 硬编码 all | settings 的 steeringMode/followUpMode 设 "all" 即一次全放（durable/README.md:660） | "成批交给模型"是可配置策略而非硬编码 |
| 未解决保留 | 批内逐项带原编号进下一轮 | 失败 run 的排队项留 inbox，oldest first 继续放置（durable/README.md:662） | pi 保留单位是整个 submission，demo 是批内逐项 |
| 值覆盖合并 | 状态型同组只留 occurred_at 最新 | pi 无此合并：inbox 按 FIFO 放置全部排队项 | "迟到旧状态"的值覆盖要靠业务层 |
| 背压 | pull 调速 + push 承接 | pi 输入全走 submit API，背压等价物是 admission 拒绝（durable/README.md:657） | pi 无 pull/push 之分，与 demo 互补 |

边界：逐项决策是 `main.ts` 顶部 `DECISIONS` 表硬编码，真实系统是提示词要求逐项检查 + 运行时记录（chapter6.md L312）；"只留最新"完全信任 occurred_at，来源时钟漂移会选错"最新"（L178）；push 型的全部保护就是时效与合并两条规则；跨对象重复（如回调与 Kafka 说同一件事）要靠接入层去重键或任务状态兜底，不属于本机制（chapter6.md L211）。

出处：书 `ai-agent-book/book/chapter6.md` L174、L178、L180、L184、L200-204、L211、L239、L312、L314-318、L321；Pi `pi/packages/agent/src/agent.ts:165-175`、`pi/packages/durable/README.md:657、:660、:662`。
