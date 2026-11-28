# 07-eval：mini 评估 harness — 程序判定 + LLM judge + Pass@2/Pass^2 双指标

## 目标是什么

验证第 7 章「评估指标：成功的定义」中 **Pass@k**（多次尝试至少一次通过）与 **Pass^k**（多次尝试全部通过）两种成功定义在同一批运行上的**数值分裂**，以及「自动化评估方法」中**程序判定优先、LLM judge 只兜开放式判断**的组合流程：同一任务跑 2 次，程序判定器给出硬结论，失败尝试交给 judge 归类原因，最后逐任务汇总两种指标。

出处：`ai-agent-book/book/chapter7.md` L82-113 —— Pass@k 定义 L84（"同一任务运行 $k$ 次，至少一次通过就计为成功"）、Pass^k 定义 L94（"同一任务运行 $k$ 次、每次均通过"）、公式 L98-101（$\mathrm{Pass@k}=1-(1-p)^k,\ \mathrm{Pass}^k=p^k$）、样本配对估计 L105-107（"通、败、通、通、败"一组的记法与 $\binom{s}{k}/\binom{n}{k}$）、统计单位一致 L113、L103 对照例（$p=0.6,k=5$ 时 Pass@5≈99.0% vs Pass^5≈7.8%）；§自动化评估方法 L281（"能用程序核验的条件，笔者优先写成程序检查"）+ L317（"让判断模型先评……最后由程序汇总各项得分"）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。零依赖，只用内置模块与全局 fetch，无需 `npm install`。
- **本地 LLM 服务（必需，无回退）**：OpenAI 兼容 `/chat/completions`，`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（常量写死在 `main.ts` 顶部）。本 demo 与其他 demo 不同：**规格规定无回退**——服务不可达、限流（HTTP 429）或返回非 200 时，demo 打印 HTTP 状态与响应体片段后以**退出码 1** 结束，不会伪造"demo 完成"。
- demo 只做纯 chat、无工具执行，唯一的写文件动作是向 demo 目录内写 `report.json`。

## 后做什么

```bash
node main.ts
```

- 无 CLI 参数、非交互、全自动：6 次任务调用（3 任务 × 2 次独立尝试，temperature=1.0）+ 最多 6 次 judge 调用（仅对失败尝试，temperature=0）。实测单次运行 22-55 秒。
- 运行结束把逐次输出、判定、judge 分类与汇总写入 demo 目录下的 `report.json`。

## 会得到什么结果

以下为 2026-11-28 真实运行（`node main.ts`，第 4 次，22.4s，退出码 0）的输出要点：

1. `[1]` 打印 3 任务与判定规则：T1=「JSON.parse(输出) 成功 且 order=="A-1024"、amount==129.5（数值比较）、status=="paid"；解析失败=format，字段不等=value」；T2=「输出中最后一个数字的数值 == 1081（允许算式文本）」；T3=「恰好 3 个非空行且每行 strip 后按 | 恰好切出 3 段=format 关卡；行集合相同但行序不一致=instruction；字段 strip 后与原始对应=value」。
2. `[2]` 逐任务 × 2 次尝试打印原始输出与判定。本次实测 6 次尝试全部通过：T1 两次均输出 `{"order":"A-1024","amount":129.5,"status":"paid"}`、T2 两次均输出 `1081`、T3 两次均输出 `苹果|5|3.2\n香蕉|12|1.8\n樱桃|0|9.9`，判定行均为 `✅ pass（mechanicalReason=value）`。
3. `[3]` 本轮无失败尝试，如实打印 `本轮无失败尝试，judge 跳过。`（judge 的解析失败重试与 unavailable 路径当日未被真实触发，已用 stub-fetch 单测单独验证：第 1 次解析失败→重试成功、两次均失败→null、字段类型错视为解析失败、evidence 截断 ≤40 字）。
4. `[4]` 汇总表两列并列：`T1 通,通 s=2/2 pass@2 1.000/1.000 pass^2 1.000/1.000`，T2/T3 同；均值行 `1.000 / 1.000 / 1.000 / 1.000`（样本估计 1-C(n-s,k)/C(n,k)、C(s,k)/C(n,k)；公式估计 1-(1-p̂)²、p̂²）。
5. `[5]` 业务含义解读段：先如实注明本次没有 s=1/2 的任务；随后打印**口径示例（明确标注"非本次实测"）**：假设 s=1/2、模式"通,败"，pass@2 样本=1-C(1,2)/C(2,2)=**100%** 而 pass^2 样本=C(1,2)/C(2,2)=**0%**——数值分裂；再给业务含义两行（pass@2 高而 pass^2 低→只适合允许重试的探索型使用；业务可靠性看 pass^k）与书中对照例（L103：p=0.6、k=5 时 Pass@5≈99.0% vs Pass^5≈7.8%）。
6. `[6]` 写 `report.json`（结构经程序校验：meta{model,baseUrl,seedless:true} + 3 条 tasks，每条 prompt + 2 条 attempts{output,pass,mechanicalReason}；summary.perTask 与顶层四项指标），随后打印总耗时与 `demo 完成`，退出码 0。
7. **模型行为的方差（当日 4 次运行、12 次任务尝试，含 temperature=0.7 与 1.0）**：全部通过，且同一 prompt 的输出**逐字相同**——本地服务对固定 prompt 表现为确定性复现。因此 s=1/2 的分裂在实测中未自然出现，由 `[5]` 的口径示例兜底展示；换用会随机波动或更弱的服务端时，`[2]`-`[4]` 会出现失败尝试，`[3]` 自动给出 judge 分类、`[4]` 的样本估计列出现 1/0 与公式列 0.75/0.25 的裂口。
8. 失败路径实测（限流期运行）：`[1]` 正常打印后，首个 chat 调用返回 HTTP 429（`routing_cooldown`，含响应体片段）→ 打印 `[错误] LLM 服务返回 HTTP 429：…` 与 `本 demo 无回退（规格要求）…`，**退出码 1**，不写 report.json、不打印"demo 完成"。

## 观察什么

- **数值分裂**：`s=1/2` 的任务上 pass@2=100% 而 pass^2=0%——同一份"1/2 通过"的记录，两种指标给出完全相反的业务结论；对照书 L103 的 99.0% vs 7.8%。本次实测模型全对、未自然出现分裂时，`[5]` 会打印明确标注"非本次实测"的 s=1/2 口径示例，把这两个数的来历摆出来（1-C(1,2)/C(2,2) 与 C(1,2)/C(2,2)）。
- **样本估计 vs 二项公式估计**：`s=1/2` 时样本估计按 L105-107 的配对逻辑给 1/0，公式估计按 L98-101 给 0.75/0.25——差别本身就是"用 2 个样本估出 p̂ 再外推"的代价，盯住汇总表里两列的裂口。
- **judge 与机械判定的分工**：`mechanicalReason` 是程序给出的硬事实（format/value/instruction 三枚举），judge 的 `category/evidence` 是模型解读。盯住 judge 会不会给出与机械原因矛盾的 category（如 reason=format 却判 value），evidence 是否守住 ≤40 字。
- **judge 自身也会失败**：judge 输出不是合法 JSON 时重试 1 次，仍失败标记 `judgeUnavailable`——LLM-as-a-Judge 也是被评估的对象（书 L317 强调程序汇总兜底）。
- **无种子的独立性（本日实测的退化形态）**：`meta.seedless=true` 只声明无种子；但 2026-11-28 的 4 次运行、12 次任务尝试中，同一 prompt 的输出**逐字相同**（连 temperature=1.0 也不改变输出）——本地服务对固定 prompt 实际是确定性复现。这正是书 L113 末句"共享状态、缓存或相同故障也会使多次运行相关"的现实版本：独立性假设退化后，pass@k/pass^k 退化为同一结果的重复计数，样本估计失去方差来源。盯住换服务端后输出是否开始分化。
- **统计单位**：汇总先逐题计算再对任务取均值（L107 τ²-bench 逐题统计、L113 统计单位一致）。对照书 L109"把 0.8 直接平方"的陷阱：跨任务平方需要"各题同 p 且独立"的额外假定，demo 不做这种合并平方。3 题均值只是演示口径，不是统计显著结论。

## 学习到了什么

- **机制**：`main()` 的 [2] 段对每任务用同一 prompt 独立调 2 次（`main.ts:237-245` 双层循环：外层遍历任务、内层按 N=2 次调用 `chat`；循环内联在 `main()` 中，无独立函数封装），3 个判定器全部程序化——T1 用 `JSON.parse` + 三字段相等（amount 数值比较，`main.ts:93`）、T2 取输出最后一个数字比较 1081（`main.ts:120`）、T3 校验行数/竖线段数/字段 strip 后逐行对应（`main.ts:143`），失败原因按 format（结构解析不了）/value（可解析但字段数值错）/instruction（结构合法但违反行序指令）三枚举（对齐书 L281 程序优先）；失败尝试由 `judgeFailure` 再发 1 次 judge 调用（解析失败重试 1 次，仍失败标记 judge 不可用，`main.ts:168-200`）；统计按任务为单位：样本估计 `1-C(n-s,k)/C(n,k)` 与 `C(s,k)/C(n,k)`（L107 的 τ²-bench 公式，n=k=2 时退化为 s>=1 / s==2），二项公式估计 `1-(1-p̂)²` 与 `p̂²`（L98-101，p̂=s/2），逐题算完再对 3 任务取均值（`main.ts:278-301`，perTask/agg 两个常量）。
- **权衡**：pass@k 与 pass^k 是同一份数据的两个视角——探索型使用（写代码生成几种实现、找数学反例，书 L80/L86）只需要一次成功，业务流程（退款客服）要求每次都成功（L94）；k 越大两者差距越夸张（L103 的 99.0% vs 7.8%）。样本估计无参数假定但只能取 0/1（n=2 太少），公式估计光滑但替你假定了 p̂ 稳定且各次独立（L109 明确警告跨题平方的额外假定）。程序判定确定性高、可反复运行（L281），judge 能读懂"错在哪一类"但自身输出要靠程序解析兜底（L317）。
- **边界**：本地服务无种子，`seedless:true` 只声明了独立性来源不可控，不等于真正独立（共享缓存、相同故障都会使多次运行相关，书 L113 末句；当日实测同一 prompt 输出逐字复现，独立性退化为重复计数）；n=2 的样本估计只能区分 {0, 1/2, 1} 三种 s，指标方差极大，demo 的均值是演示而非结论；judge 的 evidence 长度由程序截到 40 字，prompt 里也要求 ≤40 字，但模型不守约时以程序截断为准；judge category 与 mechanicalReason 冲突时两者都保留在 report.json 里，不互相覆盖；T2 的"最后一个整数"对千分位 `1,081` 做了拼接归一（`main.ts:121`），是对规格"允许算式文本"的窄扩展，纯格式校验爱好者可以删掉这一行观察差异；judge 路径在当日实测中未被触发（模型全对），其解析重试与 unavailable 逻辑以 stub-fetch 单测覆盖，真实 LLM 下的表现未验证。
- **Pi 对照**（工业实现 vs demo）：
  - `pi/packages/evals/src/harness.ts:283`：`mkdtemp(join(tmpdir(), "pi-eval-"))` 为每次运行建隔离根目录（workspace/home 子目录 L284-285、sessions 会话目录 L343）——demo 无工具无副作用，最小化为纯 chat，不需要隔离沙箱；思想同为"每次运行互不污染"。
  - `pi/packages/evals/src/harness.ts:391-412`：每次运行采集 usage（inputTokens/outputTokens/toolCalls/estimatedCostUsd 存入 runDiagnostics）与总耗时 timings（totalMs，随结果返回，L468）——demo 刻意不采 usage，把镜头留给指标本身；工业版评一次要同时回答"花多少钱"。
  - `pi/packages/evals/src/harness.ts:419-446`：finally 中 dispose session、递归删除隔离根目录、恢复被隐藏的环境变量，cleanup 失败还会与运行错误聚合成 AggregateError（L448-455）——demo 只有写 report.json 一步，无 cleanup 面积。
  - `pi/packages/evals/src/report.ts:360-414`：`summarizeEvalObservations` 按 evalSet 分组配对（L365-374），组内算 control/treatment pass rate、lift 与 flags（L375-404）——其统计单位是 evalSet 内的配对，demo 的"逐题再汇总"对齐同一原则：先在各自分组内算，再聚合，不跨组平方。
  - `pi/packages/evals/evals/smoke.eval.ts:7-17`：`describeEval` + `expect(result.output.trim()).toBe("Paris")` ——Pi 评测的判定是 vitest 断言（程序判定），没有 LLM judge；与书 L281"能用程序核验的条件优先写成程序检查"一致，demo 的 3 个判定器即最小版 expect，judge 只在失败归因时出场。
  - **差异**：pi 的 harness 是可注入的通用框架（模型选择、凭证、扩展加载、abort 信号），指标汇总在 report 层做对照实验聚合；demo 把"运行→判定→judge→指标"整条流水线展开打印，便于逐行对照书的公式与行号。
