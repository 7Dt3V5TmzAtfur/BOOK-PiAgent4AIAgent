# 04-idempotency —— 执行工具的幂等键、状态查询与取消语义

## 30 秒版本

**定理**：同键=同一意图：回执丢失先查询，键过期重提成新单。

```mermaid
stateDiagram-v2
    [*] --> REG: 同键首次提交，服务端原子登记
    state "REGISTERED 已登记" as REG
    REG --> DUP: 回执丢失后同键同参重发
    state "REPLAY_DEDUPED 去重复用" as DUP
    DUP --> [*]: 复用原单，不重发
    REG --> REJ: 同键异参
    state "REJECTED_PARAMS 参数被拒" as REJ
    REJ --> [*]: 报错返回
    REG --> EXP: 键保留 24h 到期，惰性清除
    state "EXPIRED_CLEARED 已清除" as EXP
    EXP --> REG2: 同键重提
    state "REGISTERED 新单（重复下单）" as REG2
    REG2 --> [*]: 事后按业务编号核对才显形
```

**开始前你需要知道的 3 件事**

- 幂等键由服务端原子登记去重；每次网络请求仍有各自调用 ID（chapter4.md L431）。
- Stripe 两约定：同键异参拒绝、键保留至少 24h（chapter4.md L433）。
- 提交后连接中断，先查询当前状态再决定是否重试（chapter4.md L333/L435）。

## 先做什么

- **Node ≥ 23.6**（v26.4.0 实测通过）；22.6–23.5 加 `--experimental-strip-types`。无需 LLM、无需网络、零依赖：纯内存，只用 JS 内置能力，不写任何文件。

## 后做什么

```bash
cd agent-lab/demos/04-idempotency && node main.ts    # 四幕全自动，秒级，退出码 0
```

- 无可选参数；重跑输出逐字节一致（两次运行 diff 为空）。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] 场景准备：模拟时钟 2026-03-01T09:00:00Z｜键保留 24h｜replayPolicy="safe"｜注入一次回执丢失
[2] 第一幕：CALL-1 超时 → 记「结果待确认」→ query(BIZ-1001) 命中 ORD-7001（键=K1 与本请求关联）
    判定 ✅ 已确认，未重发（网络请求 1 次，重发=false）｜订单总数=1              ← [a]
[3] 第二幕：同键同参 → deduped:true，复用 ORD-7001｜订单总数仍=1               ← [b]
    同键改地址 → "idempotency key was used with different parameters"         ← [c]
[4] 第三幕：EXPIRED_CLEARED 键保留 25h ≥ 24h，清除 → 同键重提 = 新单 ORD-7002
    判定：订单总数=2｜告警：旧键清除后重提视为新请求：应先凭业务编号核对         ← [d]
[5] 第四幕：cancel(T1) → 「停止等待」｜cancel(T2) → 「已经终止」｜cancel(T3) → 「外部操作已完成，需核对/补偿」 ← [e]
[6] 台账：ORD-7001（PAID，创建键=K1）｜ORD-7002（SHIPPED，键过期后的重复单）
[7] 登记表时间线：REGISTERED / REPLAY_DEDUPED / REJECTED_PARAMS / EXPIRED_CLEARED / …（带时间戳与调用 ID）
    网络层丢回执记录：CALL-1；客户端 pending 表：空——全部闭环                  ← [f]
```

输出逐字节确定（两次运行 diff 一致），无模型变量。

## 观察什么

- 看输出 [a]：timeout 后客户端不重发，先 `query(BIZ-1001)`——「提交后连接中断，恢复时先查询当前状态再决定是否重试」（chapter4.md L333/L435）；只凭一次读取就重新提交，仍有可能把同一操作做两遍。
- 看输出 [a][f]：「结果待确认」只存在于 submitOrder 方法体内（main.ts:181 登记、:187 确认后删除），两处打印 pending 表（main.ts:283、:352）已是空态——同步 demo 无法中途暂停观察非空表项。
- 看输出 [b][c]：同键同参 deduped:true 复用原单（[b]）、同键异参被拒（[c]）——Stripe 约定第一半：键绑定参数一致性（chapter4.md L433）。
- 看输出 [d]：键过期重提=新单——Stripe 约定第二半：保留期限（chapter4.md L433）。重复单不靠服务端报错发现，事后 `query(BIZ-1001)` 核对原业务编号才显形；惰性清扫使 EXPIRED_CLEARED 与重新 REGISTERED 同刻发生。
- 看输出 [e]：取消三态按任务阶段判定，不按取消请求本身——队列中/本地进程/外部已生效对应三种回话（chapter4.md L439）。
- 看输出 [f]：pending 表空=全部闭环——never 分支默认不可达（main.ts:197-198）：故障模型是「先生效再丢回执」，query 必命中；实测翻转该字段输出逐字节不变，要观察需改故障模型（如连接拒绝）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 恢复策略声明 | 客户端字段 replayPolicy="safe" | 工具声明 replay?: "never"/"safe"，注释=结果未知效果的恢复策略（types.ts:501-502） | 同一策略在 Pi 是工具接口的一部分 |
| 意图持久化 | pending 表在内存，进程退出即失忆 | 执行前 commitIntent 把意图落盘（durable/src/harness/tool.ts:207） | 跨崩溃重启仍可裁决 |
| 重放门槛 | safe 且依赖服务端幂等键兜底 | 落盘策略与当前声明都为 safe 才重跑（tool.ts:236-243） | 双重确认，避免按单方声明误重放 |
| 默认策略 | 默认 safe | 默认 unsafe，`tool.replay ?? "unsafe"`（tool.ts:207） | 不声明就永不重放；demo 演示工具自带幂等键才敢默认 safe |
| 服务端去重 | 单线程内存方法体原子登记 | 书 L435 要求唯一约束、条件更新或服务端幂等 | demo 无并发窗口，工业必须防「查询后、提交前」竞争 |

边界：键清除后同键重提被当新请求且服务端不报错（第三幕），只能凭业务编号核对——「隔了几天才恢复任务的助手，应先凭业务编号核对上一笔操作」（chapter4.md L433）；外部效果一旦发生，「取消」退化为「核对/补偿」（L439）。

出处：书 `chapter4.md` L333、L429-441（L431 原子登记、L433 Stripe 两约定、L435 先查询再重试、L437 结果待确认、L439 取消三态）；Pi `pi/packages/agent/src/types.ts:501-502`、`pi/packages/durable/src/harness/tool.ts:207、:236-243`；demo `main.ts:61-62、:181、:187、:197-198、:283、:352`。
