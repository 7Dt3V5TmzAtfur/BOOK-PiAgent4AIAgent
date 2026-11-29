# 07-rubric-judge —— Rubric 四档评分 + 幻觉一票否决 + 连续奖励（第 7 章 demo）

## 30 秒版本

**定理**：judge 按判据逐项打分，幻觉一票否决，汇总与奖励全交给程序。

```mermaid
flowchart LR
    R["Rubric：3 维 × 4 档判据"] --> J["judge 逐候选评分"]
    V["独立幻觉否决项"] --> J
    J --> PC["程序校验：非法重试 1 次"]
    PC -->|"仍失败"| FB["内置回退评分器"]
    PC --> AGG["程序汇总"]
    FB --> AGG
    AGG --> VO["幻觉即总分置零"]
    AGG --> PS["通过：三维均 ≥3 且无幻觉"]
    AGG --> RW["连续奖励：三维 (s-1)/3 平均"]
```

**开始前你需要知道的 3 件事**

- 开放式输出用 Rubric 列逐项判据，并按重要性加权（chapter7.md L279/L293-301）。
- 幻觉单独设否决项，触发即总分置零（chapter7.md L313）。
- judge 只负责评，程序负责校验、否决、通过与奖励汇总（chapter7.md L317/L329）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零依赖，只用内置模块与全局 fetch，无需 `npm install`。
- **本地 LLM 服务（需要，带回退）**：OpenAI 兼容 `/chat/completions`，`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（写死在 `main.ts` 顶部）。
- judge 输出非法时重试 1 次（退避 8 秒）；仍失败或服务不可达/限流时改用内置词面规则评分器，输出注明"走了回退"，退出码仍 0。
- 无工具执行、无子进程；唯一写动作是向 demo 目录写 `judge-report.json`。

## 后做什么

```bash
node main.ts
```

- 无参数、非交互：5 个候选各 1 次 judge chat（最多加 5 次重试），汇总由程序完成，通常 1 分钟内。
- Rubric、逐候选评分与依据、预期对照、否决/通过/奖励与长度偏差观察写入 `judge-report.json`。

## 会得到什么结果

```text
# judge 通路 2026-11-28 18:35 实测；「← [x]」为本 README 标注，非 demo 输出
[1] Rubric：事实正确性=Essential、完整性=Important、关联=Important
    否决项：姓名/就诊日期/诊断须有两段历史支持，虚构任一项总分置零
[2] A 完整正确 [judge]：4/4/4 hallucination=false → 与预期一致                ← [a]
    B 简短正确 [judge]：4/3/3 false（省略称呼按 Rubric 应记 factual=3）        ← [b]
    C 并列另一位医生 [judge]：2/2/2 hallucination=true（"可能是"没救回 Dr. Lee） ← [c]
    D 幻觉 [judge]：1/1/1 true；E 关联错误 [judge]：1/2/1 true（判罚比预期重）
[3] A: 否决=否｜总分=12/12｜通过=是｜连续奖励=1.000                          ← [d]
    B: 总分=10/12｜通过=是｜连续奖励=0.778
    C/D/E: 否决=是｜总分=0/12｜连续奖励=0.000
[4] 分歧标注：A/D ✓ 一致；B ✗ factual、C ✗ hallucination、E ✗ factual,hallucination ← [e]
    A/B 两行带 ⓘA完整 / ⓘB简短 长度偏差观察标记
[5] A（114 字）与 B（19 字）事实分同 4、完整性 4>3
    → 触发：事实分相同而完整性分随长度上升，存在长度偏差迹象                   ← [f]
[6] judge-report.json：usedFallback=false；demo 完成
```

回退通路（限流时）实测：开头注明"走了回退"、各行标 `[回退]`、退出码仍 0；A 4/4/4、B 3/3/3 与预期一致，但给 C/E 的 completeness 抬分（2→3、2→4）。judge 分数依赖模型当日表现；两条通路都有真实记录，输出永远标注来源。

## 观察什么

- 看输出 [c][d]：judge 实测 3/5 触发否决并归零，哪怕 C 只是并列"可能是"。否决判据的宽严直接决定通过率（chapter7.md L299/L313）。
- 看输出 [b][e]：B 的 factual=4 比 Rubric 判据宽一档。`[4]` 的 ✗ 列是"先试评、收集分歧、再补判例"的素材（chapter7.md L303）。
- 看输出 [f]：同一事实的长短对照触发长度偏差迹象。校准靠长短对照复评、把简洁性写进 Rubric（chapter7.md L291）。
- 看输出 [d]：否决、通过、奖励全部由程序计算。judge 只出三档分数加幻觉布尔（chapter7.md L317）。
- 看输出 [a]：每行带来源标注。非法 JSON、分数越界、布尔错型都会被程序拒绝并重试 1 次，仍失败走回退。
- 看输出 [e]：换回退通路时分歧变成 C/E 的 completeness 抬分。词面规则读不出"并列/错关联"，这正是把判据交给判断模型的理由（chapter7.md L317）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 分数校验 | JSON 抽取+范围+布尔三层，非法重试 1 次（main.ts:95-110/:129-142） | `validateScore` 校验 0-1 与类型，违规抛 TypeError（report.ts:93-99） | Pi 的分数来自可信管线；demo 的来自不可信模型，校验后还要兜底 |
| 判定方式 | judge 评三维档次，汇总全程序（main.ts:190-196） | vitest 程序断言，无 LLM judge（evals/smoke.eval.ts:7-17） | 答案唯一时 expect 就够；judge 只兜开放式维度（chapter7.md L281） |
| Rubric | 3 维判据加独立否决项（main.ts:23-42/:45） | Pi 无 Rubric 档次评分 | Rubric 判据表是书的方法论（chapter7.md L307-311） |
| 回退 | 词面规则评分器，标注来源不混排（main.ts:144-184） | Pi 无回退，服务不可达即失败 | demo 面向本地限流环境，降级不中断教学 |
| 奖励形状 | 连续奖励 (s-1)/3 三维平均，否决归零（main.ts:190-196） | Pi 只有 0-1 分数与 pass rate | 连续奖励公式来自书（chapter7.md L329） |

边界：judge 与 Agent 同源可能偏爱同类表达（L353-355 古德哈特），重要发布前换模型家族复评；长度偏差观察只有 A/B 一对样本，只能提示迹象；回退会系统性抬高"含关键词但关系错"的回答；rationale ≤30 字是 prompt 约定加程序截断双保险。

出处：书 `ai-agent-book/book/chapter7.md` L279/L281/L291/L293-301/L303/L305-313（L307-311/L313）/L317/L329/L353-355；`main.ts`（Rubric :23-42、否决项 :45、buildPrompt :76-89、parseJudge :95-110、judge :129-142、fallbackScore :144-184、aggregate :190-196）；Pi `pi/packages/evals/src/report.ts:93-99`、`pi/packages/evals/evals/smoke.eval.ts:7-17`。
