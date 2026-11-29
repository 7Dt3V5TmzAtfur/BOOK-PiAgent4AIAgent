# 10-handoff-chain —— 去中心化任务包交接（进展判定、卡住熔断与三要素交接记录）

## 30 秒版本

**定理**：交接带结论/适用条件/来源三要素才不失真；同版同问题反复交回就熔断上报。

```mermaid
flowchart TB
    PK["任务包：goal / artifact_refs / remaining_budget / visited_agents"] --> HB["handoff：预算递减、访问链追加、交付角色函数"]
    HB --> JD["进展判定：产物版本 + 未解决问题集合"]
    JD -->|"任一维变化 = 有进展"| HB
    JD -->|"同版同问题连续 3 次"| FB["移交熔断：拒绝移交"]
    FB --> OW["上报 owner：产物 v3 + 问题清单 + 访问链"]
    AF["accepted_facts 三要素：结论 / 适用条件 / 来源"] --> CR["关闭规则：只认兑现证据的来源引用"]
```

**开始前你需要知道的 3 件事**

- 去中心化交接链：任务包九字段随包走，运行时维护预算和交接记录（chapter10.md L489）。
- 进展判定看产物版本与未解决问题集合；同版同问题交回达上限就限制移交、把未解决问题报给负责人（chapter10.md L491）。
- 交接三件事=结论/适用条件/来源；失败模式二的传话失真靠结构化字段防（chapter10.md L475/L570/L572）。

## 先做什么

- Node ≥ 23.6（原生直跑 TS；本项目在 Node v26.4.0 验证通过）。无 npm install，只用 Node 内置模块（`node:fs`/`node:path`）。
- **无需本地 LLM 服务**：译者/审校者/记录员/摘要员/待办管理员全是确定性脚本（`needsLLM: false`）。真系统里可换成 LLM 调用，HandoffBus 控制面不变——这正是 demo 要隔离的层。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/10-handoff-chain/main.ts
```

- 无参数，非交互，全自动跑完（实测约 0.34 秒）。文件操作限于 demo 的 `sandbox/`，每次运行先清空重建。
- 产物：`sandbox/t1-draft-v1.md → t1-draft-v2.md`（场景1 修订前后译稿）、`sandbox/t2-draft-v3.md`（场景2 卡住的译稿）、`sandbox/call-123.md`（场景3 通话记录），全部由 `artifact_refs` / `accepted_facts.source` 引用。

## 会得到什么结果

```text
# 输出要点节选（「← [x]」为本 README 标注，非 demo 输出）
[1] 场景1 有进展的修订循环
    handoff#1 首次提交：登记基线版本 v1
    handoff#2 进展判定：交回#1 登记新问题（术语译法不一致）→ 允许      ← [a]
    handoff#3 进展判定：版本 v1 → v2 → 有进展；审校验收：通过           ← [b]
    最终包：artifact_refs 升 {t1-draft-v2.md, v2}；remaining_budget 8→5；
    visited_agents [translator, reviewer, translator]；open_issues 清空
[2] 场景2 卡住熔断
    handoff#3 重提交版本 v3 未变、问题未解决 → 无进展 → 允许（卡住计数只看交回流）
    handoff#4 交回#2 同一版 v3 + 同一问题 → 计数 2/3 → 允许             ← [c]
    handoff#6 交回#3 又是同版同问题 → 连续 3 次 ≥ 上限 3
    → 拒绝移交：修订卡住，移交熔断（书 L491）                          ← [d]
[3] 上报 owner 的裁决请求（JSON）：熔断原因 + 未解决问题（审校原话）+
    当前产物 {path, version: v3} + visited_agents 5 项 +
    remaining_budget 3（被拒的那次移交不扣预算）+ 处置建议              ← [e]
[4] 坏记录：甲发自由文本『客服答应下期账单减免 80 元』
    → 乙压缩成『已减免 80 元』（乙把承诺写成已发生，书 L570）
    → 丙的字符串关闭规则读到『已减免』
    → 错误结果：待办被关，用户失去下期核对账单的提醒                    ← [f]
[5] 好记录：甲发三要素 {conclusion: 已答应减免80元, applies_to: 下期账单,
    source: 通话记录#123}；乙的摘要文本同样压缩，但三要素是必填结构化字段
    → 待办保留：承诺尚未兑现（关闭依据：账单上的抵扣条目，书 L572）；
    对照行：来源为『账单抵扣条目#A-01』时才允许关闭                     ← [g]
[6] 对照小结三行 + demo 完成
```

输出为确定性脚本产物，不含时间戳与随机量，重跑结果一致。

## 观察什么

- 看输出 [a][b]：进展的两个维度分别触发——第 1 轮靠问题集合变化，第 2 轮靠版本变化；任一维变化即有进展，两维全同才是原地打转（chapter10.md L491）。
- 看输出 [c][d]：卡住计数只对"交回流"（审校→译者）计，重提交的无进展只打印不计——计数粒度直接决定熔断时机（chapter10.md L491）。
- 看输出 [e]：被拒的移交不扣预算、不追加访问链、不送达角色——世界停在最后一次成功交接，owner 收到的就是"从哪里继续"的全部状态（chapter10.md L459）。
- 看输出 [f]：失真发生在乙——把"承诺"压成"已发生"；坏规则读摘要文本，字符串一匹配就关待办（chapter10.md L570）。
- 看输出 [g]：同一组消息、同一处压缩、不同结局——压缩改不掉结构化三要素，关闭规则要求兑现证据才放行（chapter10.md L572）。
- 看输出 [d]：上限松紧是第二层权衡——太松烧预算、太紧误杀正常修订（"第一次补出处、第二次纠术语"会被 1 次上限误杀）；对比实验：`REPEAT_LIMIT` 改 2 即第二次交回熔断（chapter10.md L491）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 交接协议 | 任务包九字段 + open_issues 扩展随包走（chapter10.md L489） | 无默认实现——刻意不做 sub-agents/plan mode（pi/README.md:19） | 交接协议属编排层，按需用 extensions/packages 自加（pi/README.md:17） |
| 进展判定 | （版本, 问题集合）签名比较交回流，重复达上限熔断（chapter10.md L491） | 无内置实现（pi/README.md:15-19） | 判定口径（归一化、计数粒度）是应用层自由度 |
| 卡住兜底 | 熔断 + owner 裁决请求 | 无内置实现（pi/README.md:15-19） | 去中心化换掉 Manager 单点（chapter10.md L459），兜底必须随层一起建 |
| 三要素防失真 | accepted_facts 强制 conclusion/applies_to/source | 无内置实现（pi/README.md:15-19） | 交接三件事是协作约定而非 harness 功能（chapter10.md L475） |

边界：角色全是确定性脚本，"有进展"是字符串/集合比较——真 LLM 会产出语义相同措辞不同的问题，签名比较需先归一化，否则漏判或误判卡住。坏规则 `includes("已减免")` 与好规则 `source.startsWith("账单抵扣条目")` 同样脆弱，规则外情况（部分减免、多期账单）未覆盖。`visited_agents` 在 `handoff()` 时记入 sender（main.ts:113 口径注释），记 recipient 则链长不同。工业框架把交接做在消息路由层并有持久任务存储；demo 用进程内对象与一次性 sandbox 文件。

出处：书 `ai-agent-book/book/chapter10.md` L455-493（L457/L459/L475/L489/L491）、L568-572（L570/L572）；demo `main.ts:113`、`REPEAT_LIMIT = 3`（main.ts:22）；Pi `pi/README.md:15-19`。
