# 10-review-loop：提议者—审核者循环（外部证据、可定位反馈与完成证据检查）

## 目标是什么

验证《AI Agent 书》第 10 章的机制：用真实执行的测试作为**外部证据**驱动"确定下一项工作—执行—验证—记录进度"的 Loop 工程（`ai-agent-book/book/chapter10.md` §Loop 工程 L215-229，Loop 定义 L223），由审核者按"独立证据 + 可定位的修复条件"给出结构化意见（§提议者—审核者范式 L247-267，基本要求句 L255），并用完成证据检查器拒绝"部分完成后宣称全部完成"的过早终止（三类过早终止第一类，L219）。

## 先做什么

- Node ≥ 23.6（原生直跑 TS；本项目在 Node v26.4.0 验证通过）。无 npm install，只用 Node 内置模块。
- **无需本地 LLM 服务**：本 demo 的 proposer / reviewer / fixer 全部是确定性函数（`needsLLM: false`）。真系统里这三个角色可换成 LLM 调用，主循环控制面不变——这正是 demo 要隔离出的那层。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/10-review-loop/main.ts
```

- 无参数，非交互，全自动跑完（实测约 0.5 秒）。
- 所有文件操作与子进程限制在 demo 目录的 `sandbox/` 内；每次运行先清空重建 sandbox。
- 产物：`sandbox/solution/format.js`（proposer 产物）、`sandbox/solution/report.md`、`sandbox/run-log.jsonl`（一行一个事件）、`sandbox/test/format.test.mjs`（受保护测试，proposer/fixer 不可改）。

## 会得到什么结果

真实运行输出要点（逐条对应输出步骤）：

1. `[1]` 准备 sandbox，打印两项固定验收清单：① `node test/format.test.mjs` 全部通过（exit code 0）；② `solution/report.md` 存在且含 `tested: pass`。
2. `[2]` **完成宣称被拒**：朴素脚本只写了 `solution/format.js` 就宣布"全部完成"，检查器逐项取证——① exit code = 1（代码带 bug）、② `solution/report.md` 不存在（无证据）——宣称被拒，①② 列回工作项（书 L219 第一类）。
3. `[3]` 第 1 轮真实测试失败输出：`FAIL UTC 时间戳 -> YYYY-MM-DD: expected "2024-03-05", got "2024-3-05"`、`FAIL 千分位时间戳字符串`、`1/3 assertions passed`、`exit code = 1`；reviewer 产出结构化意见 `{"verdict":"revise","unmet":"① …全部通过（exit code 0）","where":"solution/format.js：失败断言得 \"2024-3-05\"…月份未补零","how_to_verify":"修复后重跑…应得 \"2024-03-05\""}`；并注记 report.md 宣称 pass 但证据是 exit 1——宣称与证据不符。
4. `[4]` 第 2 轮：fixer 命中错误签名 `/2024-3-/`，应用 `padStart(2, "0")` 补丁；重跑测试 `3/3 assertions passed`、`exit code = 0`；reviewer 给出 `{"verdict":"pass"}`。
5. `[5]` 交付摘要：受保护测试 sha256 全程未变；两项证据清单（① exit code = 0 且末行 `3/3 assertions passed`；② report.md 存在且含 `tested: pass`）；`run-log.jsonl` 共 13 个事件（setup / naive_claim_all_done / execute×3 / reject_premature / propose / review_read_protected_test×2 / review×2 / revise / deliver），一行一个事件（书 L195）。

## 观察什么

- **宣称 vs 证据**：朴素脚本宣称 2/2 完成，检查器独立取证 0/2 成立；第②项"无证据"是拒绝的直接原因。对比第 1 轮 report.md 已含 `tested: pass` 但 ① 仍是 exit 1——文件存在、字符串匹配只能证明"报告写了"，证明不了"测试过了"。
- **反馈的信息增量**（书 L49）：reviewer 不重读代码自评，而是拿 spawnSync 的真实退出码与输出定位 `"2024-3-05"`。若把 reviewer 换成"再读一遍代码"的同源检查，就是书中"两个审校者拿到同一份译稿"式的无效增量。
- **结构化意见的可定位程度**（书 L255）：`unmet / where / how_to_verify` 三字段分别回答"哪个要求未满足、问题在哪、修复后怎样验证"。第 2 轮的补丁完全由该意见驱动（fixer 的映射键 `/2024-3-/` 就来自失败输出）——意见越可定位，修订越确定。
- **验证器瓶颈**（书 L225）：executor 跑的是受保护测试（sha256 全程校验未变）。若测试本身不可靠（比如自行把 `TEST_SOURCE` 里期望值改错），增加轮数只会让循环重复同类错误或过早宣布完成——轮数上限 `MAX_ROUNDS = 3` 不是质量保证。
- **加角色的成本权衡**（书 L82）：本任务一个带映射表的"调校好的单 Agent"即可修完；加 proposer/reviewer 两个角色换来的是"证据独立于提议者"这一点，只有当审核者带来提议者拿不到的新证据（真实测试/截图/业务状态）且收益覆盖通信成本时才值得。
- **停止条件与失败交付**：上限 3 轮；通过则交付"通过版本 + 证据清单"，耗尽则走"进度与未解决问题"分支（书 L265）——把主循环里 `reviseFromFeedback` 返回 null 的场景看成"需输入/授权，转入等待或移交"（书 L264）即可看到这条路径。

## 学习到了什么

- **机制**：五步循环逐条落地（书 L259-265）——step1 propose 写 `format.js`+`report.md`；step2 execute 用 `spawnSync` 真实跑测试捕获 exit code 与输出；step3 review 对照验收清单产出结构化意见；step4 revise 按反馈修订（等待/移交分支同在）；step5 交付并附证据。三类过早终止（L219-221）中 demo 演示第一类：完成宣称必须逐项对照证据。事件日志按 JSONL 一行一个事件追加（L195），受保护测试由 harness 持有、审核者读取（L267）。
- **权衡**：书 L255 引 Huang 等人（ICLR 2024）——缺外部反馈的自我修订会把正确答案改错；demo 中若去掉 executor（reviewer 只读代码），第 1 轮的 `"2024-3-05"` 签名根本不会出现在证据里，fixer 无从命中。这就是"独立证据"四个字的分量：证据源必须独立于提议者的自我评估。
- **边界**：fixer 是"错误签名→补丁"的确定性映射表，只覆盖一种错误模式；签名未命中就走等待/移交分支。真系统把 proposer/reviewer 换成 LLM 后，循环控制面（验收清单、证据核对、轮数上限、run-log）一行不用改——但审核意见的质量成为新瓶颈（L225），且每轮多了模型调用的成本与延迟（L82）。
- **Pi 对照**（`pi/README.md:15-19`）：Pi 自我定位是"minimal, extensible agent harness"（L15），官方建议用 extensions / skills / prompt templates / packages 自行改装（L17），并且**刻意不内置** sub-agents、plan mode 这类多角色特性（L19："Pi ships with powerful defaults but skips features like sub-agents and plan mode"）。本 demo 的 proposer→executor→reviewer 控制面正是"Pi 之上"需要自己加装的那一层。按书 L49/L82 决定是否加装：仅当审核者带来新证据（真实测试执行、截图、业务状态）且质量收益覆盖通信与维护成本时才值得加——demo 里那 13 个事件、两次额外测试运行，就是这层加装的可见成本。
