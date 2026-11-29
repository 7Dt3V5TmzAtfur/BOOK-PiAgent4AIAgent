# 99-capstone —— 综合实验：执行→评估→进化 完整闭环（串起 01/04/07/09 四个 demo）

## 30 秒版本

**定理**：失败轨迹提炼成 SKILL.md 注入复评，前后用同一把程序尺子验收提升。

```mermaid
flowchart TB
    A["[2] 基线评估：3 任务 × 2 尝试"] --> B["[3] pass@2 / pass^2 统计"]
    B --> C["[4] 失败轨迹全文 → LLM 提炼 SKILL.md"]
    C --> D["程序校验：触发条件式 / 正文 ≤30 行"]
    D --> E["[5] 全文注入系统提示词，同任务复跑"]
    E --> F["[6] 复评统计 pass@2 / pass^2"]
    F --> G["[7] 前后对比表 + sandbox 产物"]
    G -.->|"失败形态变化指导下一次进化"| A
```

**开始前你需要知道的 3 件事**

- 本实验是四个 demo 的综合：循环=01-loop、管道=04-tool-pipe、评估=07-eval、进化=09-skill-evolution。
- pass@2 与 pass^2 是同一批运行的两个成功定义：至少一次过 vs 次次过（chapter7.md L84/L94）。
- 失败类型决定规则内容：值对格式错的轨迹只会提炼出格式规范（chapter9.md L138）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零 npm 依赖，`fetch` 直调端点。
- **本地 LLM 端点必需，无回退**：OpenAI 兼容 `/chat/completions` 且支持 tool_calls。默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`（常量在 `main.ts` 顶部）。预检 `curl -s http://127.0.0.1:3065/v1/models`。
- **端点不可达会诚实失败**：打印 `[错误]` 后退出码 1，不伪造任何结果。
- **预计 2~3 分钟**：12 次任务尝试 + 1~2 次提炼调用，实测 94~112 秒。产物写 demo 目录 `sandbox/`。

## 后做什么

```bash
node demos/99-capstone/main.ts
```

- 无参数、非交互。个别任务判定失败不算进程失败，整体照常退出 0。
- 产物：`sandbox/skill.md`（提炼产物）、`sandbox/report.json`（全量轨迹 + 两套统计）。

## 会得到什么结果

```text
# 2026-11-29 第 3 次真实运行（111.5s，退出码 0）；「← [x]」为本 README 标注，非 demo 输出
== 99-capstone：执行→评估→进化 综合闭环（01-loop + 04-tool-pipe + 07-eval + 09-skill-evolution） ==
[1] 定义工具（JSON Schema 声明；参数过 coerce+校验管道，04-tool-pipe 机制）
    calculator(a,b,op) / unit_convert(value,from,to) / date_add(date,days)
[2] 基线评估：系统提示词不含 SKILL.md（agent 循环跑任务，程序判定，失败轨迹全文记录）
  T1（计算 (1234×5678)+42，千位分隔输出）期望输出: 7,006,694
    [T1 尝试1/2]                                              ← [a]
      [轮1] tool_call × 1
        执行 calculator({"a": 1234, "b": 5678, "op": "multiply"}) → 7006652
      [轮2] tool_call × 1
        执行 calculator({"a": 7006652, "b": 42, "op": "add"}) → 7006694
    判定: ✓ pass | 最终回答: "7,006,694"（3 轮, 工具×2）
    （T1 尝试2 与 T2/T3 各 2 次同格式；本轮 6 次尝试全部 ✓）
[3] 基线统计 pass@2 / pass^2（格式：样本/公式）
  均值  s=6/6  pass@2=1.00/1.00  pass^2=1.00/1.00             ← [b]
    基线无失败样本，改用预置格式类失败轨迹（T1 工具值对、输出缺千位分隔符） ← [c]
[4] 失败归因：1 条失败轨迹全文 → LLM 提炼 SKILL.md（description 触发条件式 / 正文 ≤30 行 / 只限数值与日期格式化主题）
    --- SKILL.md 全文 ---
    ---
    name: numeric-output-format
    description: 当任务要求先调用工具计算，并只输出按千位分隔符分组的数字结果时使用 ← [d]
    ---
    # 数值输出格式规范
    - 最终答案必须按任务指定的数值格式呈现；……。来源：轨迹#1
    （共 4 条规则，正文 6 行；全文见 sandbox/skill.md）
    --- 校验：通过（name=numeric-output-format，正文 6 行，description 为触发条件式）
[5] 注入：SKILL.md 全文追加进系统提示词（模拟 skills 常驻），复跑同 3 任务 × 2 次 ← [e]
    （12 次尝试打印格式同 [a]；本轮全部 ✓）
[6] 注入后统计 pass@2 / pass^2（同任务同判定，唯一变量=注入 SKILL.md）
  均值  s=6/6  pass@2=1.00/1.00  pass^2=1.00/1.00             ← [f]
[7] 前后对比（任务 × 阶段 × 每次尝试；✓=pass，✗+判定原因）       ← [g]
  T1  基线    #1 ✓  #2 ✓   s=2/2  pass@2=1.00/1.00  pass^2=1.00/1.00
  T1  注入后  #1 ✓  #2 ✓   s=2/2  pass@2=1.00/1.00  pass^2=1.00/1.00
  （T2/T3 各两行同格式；汇总两行：基线与注入后均 s=6/6）
  注：成功率类数字逐次有波动；注入 SKILL.md 的提升不保证每次为正——这是模型表现，复评只如实报告。
  产物：…/sandbox/skill.md、…/sandbox/report.json
总耗时 111.5s
demo 完成

# 端点不可达时（退出码 1，不打印"demo 完成"）
[错误] LLM API 请求失败（网络/超时）: fetch failed               ← [h]
```

数字稳定性（如实说明，这是模型表现不是机制承诺）：

- 2026-11-29 三次运行基线均 6/6 全对，注入后仍 6/6——本模型在此端点已过天花板，`[4]` 按设计改走预置失败轨迹。
- 三次提炼的 SKILL.md 正文互不相同（name 分别为 numeric-output-formatting / numeric-formatting-output / numeric-output-format），提炼本身有波动。
- 换更弱或会波动的端点，基线会出现 ✗format / ✗value / ✗no_tool 的真实失败，轨迹全文直接进 `[4]`，对比表随之出现非平凡数字。

## 观察什么

- 看输出 [a]：一轮打印=轮数 + 工具调用。T1 两次工具轮 + 1 轮作答是 01-loop 骨架；判定行含任务号/尝试号/判定。
- 看输出 [b][f]：6/6 时两指标同为 1.00。若出现「通,败」（s=1/2），pass@2=1.00 而 pass^2=0.50——对"稳定可靠"敏感的是 pass^2（chapter7.md L94/L103）。
- 看输出 [c]：基线无失败时闭环不断链，改走预置轨迹并如实标注。失败类型决定规则落点：预置是"值对缺分隔符"，四条规则全在格式层。
- 看输出 [d]：description 是路由键，触发条件式（当…时…使用）让场景一眼可匹配；每条规则标「来源：轨迹#n」，即带来源的最小 diff（chapter9.md L126）。对照三次运行的产物可看提炼波动。
- 看输出 [e]：本 demo 全文常驻；09-skill-evolution 只常驻三行元数据、正文按需 read_file。注入方式不同，常驻 token 成本不同（pi skills.ts:358-388 是渐进披露）。
- 看输出 [g]：核心读法是「注入前后同一任务的失败形态变化」。基线 ✓✓ → 注入后 ✓✓ 说明无从提升；基线 ✗format → 注入后 ✓ 才是进化的直接证据。
- 看输出 [h]：只有端点不可达才退出 1。个别任务失败不算进程失败——失败轨迹正是 [4] 的原料。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 循环骨架 | for 循环五步：组装→请求→回填→执行→停止（main.ts:286-307） | runLoop 双 while（agent-loop.ts:172-330），stopReason 与排队消息参与控制 | pi 要处理中途注入、截断与中止；教学骨架可最小 |
| 工具管道 | coerce+校验+三通道结果（main.ts:51-95、:135-146） | 先 coerce 再校验（validation.ts:54-69），coerce 三遍 pass（coerce.ts:1-18） | demo 取最常用子集；pi 面对任意 JSON Schema |
| 程序判定 | 判定器纯函数，四枚举归因（main.ts:167-204） | vitest 断言；评估由 harness 组织并隔离环境（evals/harness.ts:82-100） | 工业评估要防运行互染；demo 单进程无状态 |
| 指标统计 | pass@2/pass^2 样本+公式并列，逐题再均值（main.ts:220-240） | report 按 evalSet 配对聚合 pass rate 与 flags（evals/report.ts） | pi 聚焦对照实验；demo 逐行对齐书的公式 |
| 进化注入 | SKILL.md 全文常驻系统提示词（main.ts:360-362） | 三行元数据常驻+正文按需 read_file（skills.ts:358-388） | pi 渐进披露省常驻 token；demo 求单变量最简 |
| 发布门槛 | 写完即用，无灰度 | 同样无灰度/回归发布闭环 | 两者都缺 ch9 L309-356 的发布机制，注入未经验证直接生效 |

边界：基线太强时无真实失败可提炼，闭环退化为预置轨迹演示；注入只改提示词，no_tool/value 类失败不在 SKILL.md 主题内，复评可能原地踏步；n=2 的样本估计只能取 {0, 1/2, 1}，均值是演示口径。

出处：书 `ai-agent-book/book/chapter1.md` L210-227、`chapter4.md` L63/L106-116/L341、`chapter7.md` L82-113（L84/L94/L98-101/L103/L105-107/L113）、`chapter9.md` L120-142（L126/L134-142/L138/L140）、L309-356；`main.ts`（管道 :51-95、工具 :97-146、任务与判定 :167-204、统计 :220-240、提炼与校验 :242-284、agent 循环 :286-319、main :321-394）；Pi `pi/packages/agent/src/agent-loop.ts:172-330`、`pi/packages/ai/src/utils/validation.ts:54-69`、`pi/packages/schema/src/coerce.ts:1-18`、`pi/packages/agent/src/types.ts:424-446`、`pi/packages/evals/src/harness.ts:82-100`、`pi/packages/evals/src/report.ts`、`pi/packages/coding-agent/src/core/skills.ts:358-388`；同仓机制本体 `demos/01-loop/main.ts`、`demos/04-tool-pipe/main.ts`、`demos/07-eval/main.ts`、`demos/09-skill-evolution/main.ts`。

知识坐标：本实验是 01-loop（循环）/04-tool-pipe（管道）/07-eval（评估）/09-skill-evolution（进化）的综合，学完这四个再来做。
