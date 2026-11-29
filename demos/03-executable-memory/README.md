# 03-executable-memory —— User as Code：事实日志 → 类型化状态 → 纯函数计算

## 30 秒版本

**一句话定理**：状态由日志派生、计算交给纯函数，同一组事实永远重算出同一结果。

```mermaid
flowchart LR
    L["事实日志：Fact 带 seq 与 source"] --> CP["checkpoint 按序折叠"]
    CP --> S["UserState 类型化状态"]
    S --> F1["纯函数一：聚合统计"]
    S --> F2["纯函数二：冲突检查"]
    S --> F3["纯函数三：约束检查"]
    F1 --> R["结果可复现可重算"]
    F2 --> R
    F3 --> R
    R -.->|"追加新事实后重跑"| L
```

**开始前你需要知道的 3 件事**

- User as Code 两阶段：事实先进日志，再折叠成带类型的状态（chapter3.md L126）。
- 三个纯函数：聚合统计、冲突检查、约束检查（chapter3.md L160-199）。
- 可复现是硬要求：同一组事实得到可测试的结果（chapter3.md L124）。

## 先做什么

- Node ≥ 23.6：类型剥离默认启用，`node main.ts` 直接运行；22.6–23.5 需加 `--experimental-strip-types`。实测 Node v26.4.0，版本边界依据 nodejs.org 文档。零依赖，无需 `npm install`。
- 不需要本地 LLM（needsLLM=false）：全确定性、无网络调用。事实日志是内置脚本数据，8 条 `Fact[]` 复刻书例。「对话→事实日志」的 LLM 提取属 03-memory 职责。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/03-executable-memory
node main.ts
```

无参数、无选项，单次运行约 0.1 秒。

## 会得到什么结果

一次真实运行的输出节选，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
[1] #1 passport_set {"number":"AB1234567","country":"US","expiryDate":"2025-02-18"} source=对话轮次 3   ← [a]
    …（共 8 条：护照 1 / 行程 3 / 用药 2 / 过敏 2；Chicago 国内行程为演示过滤补充）
[2] passport: AB1234567 (US) 有效期至 2025-02-18
    trips(3): Tokyo(2025-01-15, 国际) Paris(2025-06-10, 国际) Chicago(2025-03-20, 国内)                  ← [b]
    health: 用药 2 种 / 过敏 2 项
[3] 2025 年国际行程数 = 2                                                                                ← [c]
[4] 冲突: (用药 Amoxicillin [penicillin] × 过敏 Penicillin [penicillin]) → 送入处理队列                  ← [d]
[5] alerts = [(Tokyo, 34), (Paris, -112)]                                                                ← [e]
[6] 追加 #9 passport_renewed {"expiryDate":"2026-05-01"} → alerts = []（东京剩 471 天 / 巴黎剩 325 天）    ← [f]
[7] 同一日志两次 checkpoint 深比较: ✓（8 条与 9 条各验一次）                                              ← [g]
断言 5 项全部 ✓
demo 完成
```

数字稳定性：全流程确定性，无 LLM、无时钟、无随机。每次运行输出逐字节一致，断言失败以退出码 1 结束。

## 观察什么

- 看输出 [b]：状态含护照/行程/健康三类。HealthProfile 并入同一日志由 checkpoint 重建，属 demo 扩展（chapter3.md L170-182 未规定存储位置）。
- 看输出 [c]：3 条行程只统计出 2 条国际——`isInternational` 过滤掉国内行程（chapter3.md L165）。
- 看输出 [d]：用药×过敏共 4 个组合，只有 1 对入队——冲突判据是同类 `drugClass` 相等（chapter3.md L177）。
- 看输出 [e]：巴黎是 -112 的负数——直接用 expiry 减 departure，过期在数值上自然体现（chapter3.md L191-192）。
- 看输出 [f]：追加换发事实后告警清空——状态被日志派生，计算是纯函数、可重算。
- 看输出 [g]：两次折叠深比较相等——无随机、无时钟、无环境依赖（chapter3.md L124）。可自行调换日志顺序，观察哪些输出变化。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 事实进入 | Fact 带 seq/source/at 追加进 append-only 日志 | 无记忆状态层，上下文文件整篇注入 | Pi 面向规则文档，不提取逐条用户事实 |
| 状态重建 | checkpoint 按序折叠，passport 覆盖、trip 累加（L126） | 无折叠，读到什么注入什么 | 整篇文档无需派生，改动由人直接编辑 |
| 计算职责 | 聚合/冲突/约束三个纯函数，日期与集合比对不靠模型 | 无对应机制 | 模型只管语义理解，确定性计算交给程序（L122、L124） |
| 可复现 | 同一日志两次折叠深比较相等 | 无对应机制，文件内容随人改动 | 日志只追加且计算无环境依赖 |
| 注入物 | 派生状态的计算结果 | 上下文文件原文 | 共同点是都来自确定性读取，差异在注入原文还是计算结果 |

出处：chapter3.md L122/L124（模型与程序的分工、可复现）、L126（两阶段流程）、L130-158（状态类型定义）、L160-199（三个纯函数）；`pi/packages/coding-agent/src/core/resource-loader.ts:214-233`、`:269-303`（按祖先目录顺序读出 AGENTS.md/CLAUDE.md 等并注入，无日志、无折叠、无类型化状态）；工业 UaC 见书脚注（Li, Bojie 2026）。
