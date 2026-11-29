# 10-review-loop —— 提议者—审核者循环（外部证据、可定位反馈与完成证据检查）

## 30 秒版本

**定理**：宣称不算完成；真实执行的证据逐项核对才算。

```mermaid
sequenceDiagram
    participant P as 提议者
    participant E as 执行者
    participant R as 审核者
    participant T as 受保护测试
    P->>R: 朴素宣称"全部完成"（未跑测试）
    Note over R: 取证：exit 1 + report 缺失 → 拒绝
    P->>E: 第 1 轮 format.js（自带 bug）
    E->>T: spawnSync 真实执行
    T-->>R: FAIL 2024-3-05（1/3，exit 1）
    R-->>P: revise：unmet/where/how_to_verify
    P->>E: 第 2 轮补丁：月份补零 → 重跑
    T-->>R: 3/3，exit 0
    R-->>P: pass：交付产物 + 证据清单
```

**开始前你需要知道的 3 件事**

- Loop 工程：真实执行的测试驱动"确定下一项—执行—验证—记录进度"（chapter10.md L215-229，L223）。
- 提议者—审核者基本要求：独立证据 + 可定位的修复条件（chapter10.md L247-267，L255）。
- 三类过早终止的第一类是"部分完成后宣称全部完成"（chapter10.md L219）。

## 先做什么

- Node ≥ 23.6（原生直跑 TS，v26.4.0 验证通过）；无 npm install，只用内置模块。
- 无需本地 LLM：proposer/reviewer/fixer 全是确定性函数（`needsLLM: false`），主循环控制面与 LLM 无关。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/10-review-loop/main.ts
```

- 无参数，非交互，全自动约 0.5 秒；文件操作与子进程限于 demo 的 `sandbox/`（每次先清空重建）。
- 产物：solution/format.js、solution/report.md、run-log.jsonl（一行一个事件）、test/format.test.mjs（受保护测试，proposer/fixer 不可改）。

## 会得到什么结果

```text
# 输出要点节选（「← [x]」为本 README 标注，非 demo 输出）
[1] 验收清单：① node test/format.test.mjs 全过（exit 0）② report.md 含 tested: pass
[2] 完成宣称被拒：只写 format.js 就宣布"全部完成"
    取证 ① exit code = 1 ② report.md 不存在 → 两项列回工作项       ← [a]
[3] 第 1 轮：FAIL UTC 时间戳 expected "2024-03-05", got "2024-3-05"；
    1/3 assertions passed，exit code = 1                          ← [b]
    reviewer revise：where=月份未补零，how_to_verify=重跑应得 "2024-03-05"  ← [c]
    注记：report.md 宣称 pass 但证据是 exit 1                      ← [d]
[4] 第 2 轮：fixer 命中 /2024-3-/，padStart 补丁 → 3/3、exit 0
    reviewer {"verdict":"pass"}                                   ← [e]
[5] 交付摘要：受保护测试 sha256 未变；证据两项；run-log.jsonl 13 个事件
    （setup/naive_claim_all_done/execute×3/reject_premature/propose/
    review_read_protected_test×2/review×2/revise/deliver）          ← [f]
```

数字稳定性：run-log 事件带墙钟时间戳，逐次不同；忽略时间戳后其余输出逐字节一致。

## 观察什么

- 看输出 [a][d]：宣称 2/2、独立取证 0/2——report.md 写了 pass，证据却是 exit 1；字符串匹配证明不了"测试过了"（chapter10.md L219）。
- 看输出 [b][c]：审核者不重读代码自评，拿 spawnSync 的真实退出码与输出定位 `"2024-3-05"`；unmet/where/how_to_verify 回答"缺什么、在哪、怎样验证"——意见越可定位，修订越确定（chapter10.md L49/L255）。
- 看输出 [e]：修好的正是测试指出的事——去掉 executor，`/2024-3-/` 这个签名不会出现在证据里，自我修订只会把对的改错（chapter10.md L255）。
- 看输出 [f]：sha256 全程未变——验证器不可靠时加轮数只会重复同类错误，`MAX_ROUNDS = 3` 不是质量保证（chapter10.md L225）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 多角色循环 | proposer→executor→reviewer 五步 | 刻意不内置 sub-agents/plan mode（pi/README.md:19） | 编排差异大，按需用 extensions/packages 自加（pi/README.md:17） |
| 外部证据 | spawnSync 真实执行受保护测试 | 无内置审核者角色（pi/README.md:15-19） | 证据须独立于提议者自评（chapter10.md L255） |
| 结构化反馈 | revise 意见含 unmet/where/how_to_verify | 无内置实现（pi/README.md:15-19） | 可定位程度决定修订确定性 |
| 加装成本 | 13 个事件 + 两次额外测试运行 | minimal harness 默认单 Agent（pi/README.md:15） | 审核者带来新证据且收益覆盖通信成本才值得加 |

权衡：缺外部反馈的自我修订会把正确答案改错（chapter10.md L255，Huang 等 ICLR 2024）。边界：fixer 是"签名→补丁"映射表，只覆盖一种错误模式，未命中走等待/移交分支（chapter10.md L264/L265）；换 LLM 后瓶颈变成审核意见质量（L225）与每轮调用成本（L82）。

出处：书 `ai-agent-book/book/chapter10.md` L195、L215-229（L219/L223/L225）、L247-267（L255/L259-265/L264/L265/L267）、L49、L82；demo `main.ts`（`MAX_ROUNDS = 3`、run-log 事件）；Pi `pi/README.md:15-19`。
