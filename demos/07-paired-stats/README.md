# 07-paired-stats —— 配对比较：gains/losses、McNemar 四格、CI 与 flaky（第 7 章 demo，确定性）

## 30 秒版本

**定理**：总分相同也能藏退步；逐题配对才能看清两个配置的真实差别。

```mermaid
flowchart LR
    P["同一批任务键配对两配置"] --> G["逐键差值：gains 与 losses"]
    G --> D["只看不一致对：only-A 与 only-B"]
    D --> M["McNemar 四格表"]
    G --> F["同键跨 run 结果不一致 = flaky"]
    P --> SE["单组成功率：SE 与 95%CI"]
    SE --> W["正态近似与 Wilson 并列"]
```

**开始前你需要知道的 3 件事**

- 单组成功率的 SE ≈ sqrt(p̂(1-p̂)/n)（chapter7.md L653-655）。
- 配对分析把结果分四格，McNemar 只看不一致的对（chapter7.md L659）。
- 仅看总分会漏掉"换地址"式的回归（chapter7.md L683）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零依赖，只用 `node:fs`/`node:path`，无需 `npm install`。
- **无需 LLM**：全部数据内置（4 个任务键 + 100 道题 + 3 案例 × 2 run），不发任何网络请求。`main.ts` 顶部按约定保留服务常量但未使用。

## 后做什么

```bash
node main.ts
```

- 无参数、非交互，瞬时完成（实测 0.088s）。
- 四部分数字结果写入 `stats-report.json`。

## 会得到什么结果

```text
# 真实运行（0.088s，退出码 0，确定性）；「← [x]」为本 README 标注，非 demo 输出
[1] 键集合守卫：去掉一个键再比较 → ValueError: 两个配置需要覆盖相同的任务和种子 ← [a]
    gains = ["查配送","改时段"]  losses = ["换地址"]  净差 = +25%               ← [b]
    总体成功率：A = 50.0% → B = 75.0%；仅看总分会漏掉「换地址」的回归
[2] 四格表：both-pass=1、only-A=1 ["换地址"]、only-B=2、both-fail=0
    差异集中在中间两格；一致格不贡献差异，McNemar 只看不一致对                  ← [c]
[3] p̂ = 70/100，SE = sqrt(p̂(1-p̂)/n) = 4.58pp
    正态 95%CI ≈ 70% ± 8.98pp ≈ 书 L657 的 ±9pp；Wilson 95%CI = [60.4%, 78.1%] ← [d]
[3] 两种 70→73：B1 保底型 +3/-0；B2 大换血 +23/-20；成功率同为 73.0%            ← [e]
[4] flaky：c1={1} 稳定、c2={0} 稳定、c3={0,1} ← flaky                          ← [f]
[5] 多重比较提示：预指定主指标、收紧阈值、换未参与筛选的题复测                   ← [g]
[6] stats-report.json：四部分数字齐全；demo 完成
```

全部数据内置，输出完全确定性；数字来自构造的夹具，不依赖任何模型表现。

## 观察什么

- 看输出 [a]：去掉一个键比较即抛错。配对的前提是两配置覆盖同一批任务与种子（chapter7.md L673-674）。
- 看输出 [b]：总分 +25pp 看似大胜，逐题一拆就露出"换地址"退步。净差分子是 2 胜减 1 败，不是新通过 2 题（chapter7.md L683）。
- 看输出 [c]：差异全落在 only-A/only-B 两格。把 4 格当独立样本算卡方，就丢掉配对设计的全部好处（chapter7.md L659）。
- 看输出 [d]：p̂=0.7、n=100 时正态与 Wilson 都约 ±9pp。n 调小或 p̂ 推向极端时正态会越界，Wilson 仍守住 [0,1]（chapter7.md L657）。
- 看输出 [e]：B1 与 B2 在任何只看总分的报表里完全一样。只有逐题配对能暴露 B2 的 20 道退步（chapter7.md L659）。
- 看输出 [f]：flaky 标记在 caseId 层不在 run 层。两次 run 单独看都正常，聚合才暴露波动（chapter7.md L661）。
- 看输出 [g]：几十组对比里挑最大差异，几乎必然挑到噪声。预指定主指标、收紧阈值、换题复测是三道防线（chapter7.md L685）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 配对计算 | 逐行移植书 Python，键不一致直接抛错（main.ts:44-73/:50） | `resolvePair` 把缺 run 与未 scored 剔入 blockedPairs（report.ts:250-282） | 同一原则：数据对不齐就拒绝计算，不静默对齐（chapter7.md L673-674） |
| 差值统计 | gains/losses 加净差，只有 0/1 结果（main.ts:44-73） | `summarizeMetric` 算配对 meanDelta，支持任意连续指标（report.ts:284-305） | Pi 面向 token/成本/时延；demo 面向书的公式 |
| flaky | caseId 聚合结果集合，size>1 即标记（main.ts:196-209） | `comparisonFlags` 按 caseId+variant 建键，另有 no-lift 等旗标（report.ts:337-358） | demo 只复刻 flaky 一种 |
| 区间 | 正态与 Wilson 并列（main.ts:79-91） | Pi 不算置信区间，只算 pass rate 与 lift | 区间量化是书的统计补充（chapter7.md L653-657） |
| 四格 | 同一次遍历顺带统计（main.ts:63-66） | Pi 无 McNemar，差异用 lift 与 flags 表达（report.ts:337-358） | McNemar 检验是书的方法论 |

边界：正态近似在 n 小或 p̂ 极端时失真，demo 的 n=100 恰在舒适区；SE 把 n 题当独立抽样，同任务多次运行应先汇总到任务层（L661），demo 只演示检测、未演示聚类区间；预期收益只有 2-3pp 时几十道题难以精确估计（L663），B1/B2 的差异在真实数据里可能落在 CI 内；多重比较段只是提示，未实现任何校正计算。

出处：书 `ai-agent-book/book/chapter7.md` L647-685（L653-655/L657/L659/L661/L663/L665-681/L683/L685）；`main.ts`（pairedCompare :44-73、键守卫 :47-51、四格 :63-66、正态 CI :79-83、Wilson :86-91、两种 73% :104-113/:164-170、flaky :196-209）；Pi `pi/packages/evals/src/report.ts:250-282、:284-305、:337-358`。
