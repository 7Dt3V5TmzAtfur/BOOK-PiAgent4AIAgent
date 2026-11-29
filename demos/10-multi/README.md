# 10-multi —— 双 worker 原子登记、无保护对照与崩溃恢复通知重放

## 30 秒版本

**定理**：抢登记只能成功一次——一条带条件的 UPDATE 同时完成检查和写入。

```mermaid
sequenceDiagram
    participant M as main.ts（主控）
    participant A as worker 甲
    participant B as worker 乙
    participant D as SQLite 库
    M->>A: spawn 并发提交（场景A）
    M->>B: spawn 并发提交
    A->>D: 条件 UPDATE：winner 仍为空才写入
    D-->>A: changes=1，登记成功
    B->>D: 同一条条件 UPDATE（后到）
    D-->>B: changes=0，沿用已登记结果
    Note over A,D: 场景B 对照：检查与写入拆开，两读都见 NULL
    A->>D: 无条件写入（先到）
    B->>D: 无条件写入（后到）
    Note over D: 双登记：winner 只留后写者的值
```

**开始前你需要知道的 3 件事**

- 原子性=两个结果同时到达只发生一次状态转换；幂等=同一事件重复投递沿用已有结果（chapter10.md L327）。
- 书的正面写法是单条 SQLite 条件 UPDATE，claimed 即登记成功（chapter10.md L331-344）。
- 检查与写入拆开就可能都读到空值（L346）；Manager 崩溃后凭同事务的待发通知补发（L348）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测，`node:sqlite` 自 22.5 内置）。
- 无需本地 LLM（不调用模型）、无需网络、无需安装依赖（只用 `node:sqlite`/`node:child_process`/`node:fs`/`node:path` 内置模块）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/10-multi
node main.ts
```

- 无可选参数：三个场景自动顺序执行，总时长约 2 秒。
- 产物是 `sandbox/` 下三个 SQLite 库（atomic.db / racy.db / crash.db），每轮删除重建，目录内不新增其他文件。
- main.ts 用 `child_process.spawn`（非 spawnSync）起子进程；worker.ts 是两场景 worker 与场景C Manager 共用入口。

## 会得到什么结果

```text
# 输出要点节选（连跑 8 轮摘录；「← [x]」为本 README 标注，非 demo 输出）
[1] 场景A 原子登记（本轮 winner=乙）
    乙 登记成功                                        ← [a]
    乙 重试一次：沿用已登记结果
    甲 沿用已登记结果
    甲 重试一次：沿用已登记结果
    "登记成功"出现 1 次（期望恰好 1）→ ✓               ← [b]
    "沿用已登记结果"出现 3 次（期望 3）→ ✓
[2] 场景B 无原子保护对照
    甲 已写入 (读到 winner=NULL)
    乙 已写入 (读到 winner=NULL)
    表内容 winner=甲（另一轮可能是乙：两条都写入，后写覆盖先写）    ← [c]
    两个执行者都读到空值：2/2 → ✓
[3] 场景C 崩溃恢复
    [Manager] 事务已提交：登记 winner=甲 + 待发通知 n-001(乙, terminate, acked=0)   ← [d]
    [重启#1] [补发] n-001 -> 乙: terminate（乙首次处理即停止分支、清理资源，回执丢失，[模拟] 剧本步骤）
    [重启#2] 重复通知 n-001，沿用上次处理结果；这次回执送达，置 acked=1    ← [e]
    [重启#3] 没有 acked=0 的待发通知，收尾完成          ← [f]
    终态：winner=甲；notify: n-001 acked=1；notify_seen: [n-001]
demo 完成
```

数字稳定性：winner 身份跨轮随机（场景A 8 轮实测甲×3、乙×5；场景B 后写者赢），登记/沿用计数与场景C 终态恒定，8 轮退出码全 0；按 winner 归一化后输出逐字节一致。

## 观察什么

- 看输出 [a][b]：两个 worker 同抢一个槽位，登记成功恰好 1 次——单条 UPDATE 在一个语句里完成"检查没人登记"与"写入提交者"，原子性来自 SQL 本身（chapter10.md L327/L346）。
- 看输出 [b]：3 次"沿用"覆盖两个方向——赢家对同一 UPDATE 重试（提交方，L329）与后到者认输；场景C 乙凭编号认出重发通知（投递方，L348）。
- 看输出 [c]：丢的是先写者的登记且全程无报错——两个检查都在写入前通过，无条件 UPDATE 后写覆盖先写（chapter10.md L346）；500ms 固定延迟（worker.ts:41）让双登记确定性复现，真实系统里它是概率事件，书用"就**可能**"。
- 看输出 [d]：登记结果与待发通知写进同一笔事务——重启后"谁还没被通知"只能来自登记那一刻一起落盘的清单，拆两笔事务中间崩溃就没人被通知（chapter10.md L348）。
- 看输出 [e]：重复通知凭唯一编号被认出、直接沿用上次处理结果——at-least-once 投递 + 接收端 notify_seen 去重 = 效果上的 exactly-once 处理（chapter10.md L348/L425-427）。
- 看输出 [f]：acked 状态收敛为 1、无待补发——回执丢失那一轮是 `[模拟]` 标注的剧本步骤，对应该书"只是确认消息丢了"的预设（chapter10.md L348）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 编排层 | Manager + 双 worker 并行收尾 | 刻意不内置 sub-agents/plan mode（pi/README.md:19） | 编排形态差异大（管理者/辩论/群聊），留给用户按需拼装 |
| 收尾原语 | SQLite 登记表 + 通知表 + notify_seen 去重表 | 无内置实现（pi/README.md:15-19） | 登记、幂等、通知重放是应用层协议，官方路径是 extensions/packages 自加（pi/README.md:17） |
| 原子性来源 | 单条条件 UPDATE（比较并交换，worker.ts:28） | 无内置实现（pi/README.md:15-19） | 一句 SQL 把"谁先到"压缩成存储层一行判断 |
| 崩溃恢复 | 登记+待发通知同事务，重启补发 acked=0（worker.ts:55-58） | 无内置实现（pi/README.md:15-19） | 崩溃点未知，只有同事务落盘的清单可据 |
| 内核形态 | 教学专用双文件约 260 行 | minimal, extensible harness（pi/README.md:15） | demo 摊开机制；Pi 留最小内核让用户改装 |

权衡：所有提交串行过 SQLite 单写者锁；busy_timeout（worker.ts:18）把"立刻失败"换成"等待"——写事务越长其他 worker 卡得越久。是否值得多 Agent 另算：先看反馈的信息增量（L49），质量或时间收益覆盖通信、重复计算与维护成本才扩规模（L82；成本口径 L68：集群 2700 万 token 对独立并行 650 万）。

边界：demo 只覆盖"找到一个合格结果就收尾"；"收集全部结果"要等所有必需分支结束并分别记录成功、失败、未完成项（chapter10.md L350）。场景C 回执丢失是标注的剧本事件。node:sqlite 无 `.transaction()` 助手，须手动 BEGIN/COMMIT；去掉 busy_timeout PRAGMA 后写锁冲突直接抛 `database is locked` 退出非 0（实测）。demo 不回答"要不要并行"——那是 L45-83 的判断题。

出处：书 `ai-agent-book/book/chapter10.md` L327、L329、L331-344、L346、L348、L350、L425-427、L45-83（L47/L49/L66/L68/L82）；demo `worker.ts:18、:28、:41、:55-58`、`main.ts`；Pi `pi/README.md:15-19`。
