# 07-eval —— mini 评估 harness：程序判定 + judge 归因 + Pass@2/Pass^2（第 7 章 demo）

## 30 秒版本

**定理**：同一任务跑 2 次，"至少一次过"与"次次过"是两个差距巨大的成功定义。

```mermaid
flowchart LR
    T["3 个任务"] --> R["同一 prompt 独立尝试 2 次"]
    R --> M["程序判定：pass 与失败原因三枚举"]
    M -->|"失败"| J["LLM judge 归类失败原因"]
    M -->|"全部判定完"| S["逐任务汇总两种指标"]
    J --> S
    S --> K["pass@2：至少一次过"]
    S --> K2["pass^2：每次都过"]
```

**开始前你需要知道的 3 件事**

- Pass@k 是同一任务跑 k 次、至少一次通过就计成功（chapter7.md L84）。
- Pass^k 要求 k 次全部通过；k 越大两个指标差距越夸张（chapter7.md L94/L98-101）。
- 能用程序核验的条件优先写成程序检查，judge 只兜开放式判断（chapter7.md L281/L317）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零依赖，只用内置模块与全局 fetch，无需 `npm install`。
- **本地 LLM 服务（必需，无回退）**：OpenAI 兼容 `/chat/completions`，`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（写死在 `main.ts` 顶部）。
- 服务不可达、限流或返回非 200 时，打印状态与响应片段后以退出码 1 结束，不伪造"demo 完成"。
- 只做纯 chat、无工具执行；唯一写动作是向 demo 目录写 `report.json`。

## 后做什么

```bash
node main.ts
```

- 无参数、非交互：6 次任务调用（3 任务 × 2 次，temperature=1.0）加最多 6 次 judge 调用（temperature=0），实测 22-55 秒。
- 逐次输出、判定、judge 分类与指标汇总写入 `report.json`。

## 会得到什么结果

```text
# 2026-11-28 第 4 次真实运行（22.4s，退出码 0）；「← [x]」为本 README 标注，非 demo 输出
[1] 判定规则：T1 解析成功且 order/amount/status 三字段相等；
    T2 最后一个数字 == 1081；T3 恰好 3 行 × 每行 3 段且字段逐行对应
[2] T1 尝试1：{"order":"A-1024","amount":129.5,"status":"paid"}
    ✅ pass（mechanicalReason=value）                                        ← [a]
    T1-T3 共 6 次尝试全部通过，判定行同格式
[3] 本轮无失败尝试，judge 跳过。                                            ← [b]
[4] T1 通,通 s=2/2 pass@2 1.000/1.000 pass^2 1.000/1.000                    ← [c]
    均值行：1.000 / 1.000 / 1.000 / 1.000
[5] 口径示例（非本次实测）：s=1/2、模式"通,败"时
    pass@2 = 1-C(1,2)/C(2,2) = 100%，pass^2 = C(1,2)/C(2,2) = 0%            ← [d]
    业务含义：pass@2 高而 pass^2 低 → 只适合允许重试的场景；可靠性看 pass^k
[6] 已写 report.json；demo 完成
# 限流期运行对照：[错误] LLM 服务返回 HTTP 429 → 退出码 1，不写 report.json   ← [e]
```

汇总数字依赖模型当日表现：当日 4 次运行 12 次尝试全对、同 prompt 输出逐字相同。换更弱或会波动的服务端，`[2]`-`[4]` 会出现失败尝试与 s=1/2 的分裂；成功率类数字看趋势即可。

## 观察什么

- 看输出 [d]：s=1/2 时 pass@2=100% 而 pass^2=0%。同一份记录给出相反结论：探索型只求一次成功，业务可靠性要求每次成功（chapter7.md L80/L86/L94/L103）。
- 看输出 [c]：两列是样本估计与二项公式估计。s=1/2 时前者给 1/0、后者给 0.75/0.25——"估 p̂ 再外推"的代价（chapter7.md L98-101/L105-107）。
- 看输出 [b]：judge 缺席是全对的退化形态。程序判定先给硬结论，judge 只兜失败归因（chapter7.md L281/L317）。
- 看输出 [b]：judge 的解析失败重试与 unavailable 路径当日未真实触发。该路径由 stub-fetch 单测覆盖，evidence 由程序截到 40 字。
- 看输出 [a]：同 prompt 的两次输出逐字相同。本地服务实际确定性复现，pass@2 退化为重复计数（chapter7.md L113）。
- 看输出 [c] 后的均值行：先逐题计算、再对 3 任务平均。跨任务直接平方需要"同 p 且独立"的额外假定，demo 不做合并平方（chapter7.md L107/L109）。
- 看输出 [e]：无回退是规格要求。服务不可达即退出码 1，不写报告、不伪造完成。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 判定 | 3 个程序判定器，失败才调 judge（main.ts:93/:120/:143/:168-200） | vitest 断言 `expect(...).toBe("Paris")`，无 LLM judge（evals/smoke.eval.ts:7-17） | 答案唯一时 expect 就够；judge 只兜开放式归因（chapter7.md L281） |
| 多次尝试 | 同 prompt 独立 2 次，双层循环（main.ts:237-245） | harness 按运行组织，无 pass@k/pass^k 统计 | 多次尝试统计是书的方法论，Pi 未实现 |
| 指标汇总 | 样本估计与公式估计并列，逐题再均值（main.ts:278-301） | report 层按 evalSet 配对算 pass rate、lift 与 flags（report.ts:360-414） | Pi 聚焦对照实验；demo 逐行对照书的公式 |
| 运行隔离 | 无工具无副作用，最小化为纯 chat | 每次运行 `mkdtemp` 建隔离根目录（harness.ts:283） | demo 无状态可泄漏；Pi 要防运行互染 |
| 用量计量 | 刻意不采 usage，镜头留给指标 | 每运行采 usage 与 totalMs，失败路径同样附加（harness.ts:391-412、:461、:468） | 工业评测要同时回答"花多少钱" |
| 清理 | 只写 report.json 一步，无清理面积 | finally 删目录并恢复环境变量，失败聚合成 AggregateError（harness.ts:419-446、:448-455） | Pi 把 cleanup 失败当一等错误上抛 |

边界：本地服务无种子，`seedless:true` 只声明独立性不可控，输出逐字复现使 pass@k 退化；n=2 的样本估计只能取 {0, 1/2, 1}，均值是演示口径；judge category 与 mechanicalReason 冲突时两者并存于 report.json；T2 的千分位归一是对规格的窄扩展，删掉可观察差异。

出处：书 `ai-agent-book/book/chapter7.md` L80/L82-113（L84/L94/L98-101/L103/L105-107/L109/L113）、L281、L317；`main.ts`（判定器 :93/:120/:121/:143、judgeFailure :168-200、双循环 :237-245、统计 :278-301）；Pi `pi/packages/evals/src/harness.ts:283、:391-412、:419-446、:448-455、:461、:468`、`pi/packages/evals/src/report.ts:360-414`、`pi/packages/evals/evals/smoke.eval.ts:7-17`。
