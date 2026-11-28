# 05-edit-routes —— 编辑三路线消歧

## 目标是什么

验证书中第 5 章 §Coding Agent 中的文件编辑工具（`ai-agent-book/book/chapter5.md` L305-335）提出的三种编辑定位路线如何消解歧义：**old/new 唯一匹配**——无匹配或多处匹配时返回位置与诊断、文件保持原样（L315；L317 的两处 `timeout = 30` 只改一处的例子）；**基于同一初始快照的批量行号编辑**——由工具检查重叠区间并整体应用（L321-323）；**首尾锚点**——先检查两段原文先后顺序，只有一处区间符合条件才动手，多候选则逐组报告位置，可用函数名等锚点消歧（L329-331）。无 LLM、无网络，单文件 `main.ts` 确定性运行。

## 先做什么

- Node ≥ 22.18（直接运行 TS；本 demo 在 **Node v26.4.0** 验证通过）。
- **不需要本地 LLM 服务**：本 demo 为纯确定性脚本（规格 needsLLM=false），不调用任何模型、不发任何网络请求。
- 唯一依赖：Node 内置模块 `node:fs` / `node:path`。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/05-edit-routes/main.ts
```

- 无可选参数；每次运行先 `rm -rf` 并重建 demo 目录内 `sandbox/`（夹具 `services.conf` 15 行、`code.js` 31 行均在其中生成），全部文件操作限制在 `sandbox/` 内。
- 全程约 0.1 秒。规格机制字段写的 `main.mjs` 按任务步骤统一为 `main.ts`（Node 直接运行 TS，单文件不变）。

## 会得到什么结果

以下为 2026-11-28 实跑输出要点（`node main.ts`，exit=0，两次运行输出逐字节一致）：

- `[2]` R1 只给 `timeout = 30`：`[editor-unique] R1 → REJECT: Found 2 occurrences of edits[0] in sandbox/services.conf. Each oldText must be unique. Please provide more context to make it unique.`，附 `匹配位置: 第 4 行、第 10 行`，文件保持原样。
- `[3]` R2 用 `[download]\ntimeout = 30` 定位：ACCEPT，unified diff 仅把 `[download]` 小节的 `timeout = 30` 改为 `60`（第 10 行 `[upload]` 的 `timeout = 30` 不受影响）。
- `[4]` R3 行号区间 [2,4] 与 [4,6]：`[editor-lines] R3 → REJECT: …overlap in sandbox/code.js (共享 第 4 行)…no partial apply`，不做部分应用。
- `[5]` R4 区间 [2,3] 与 [6,8]：ACCEPT，日志注明"倒序应用，第二个行号基于初始快照仍正确"，diff 显示两处替换分别落在初始快照的第 2-3 行、第 6-8 行（第 6-8 行命中的是 `uploadRetry`，而 `downloadRetry` 中相同的源码行 21-23 未被动过——行号路线只认行号）。
- `[6]` R5 锚点 `head="  const MAX = 3;" / tail="  return delay;"`：`[editor-anchor] R5 → REJECT: Found 2 head→tail combinations…`，附 `候选区间: (第 5 行 → 第 14 行)、(第 20 行 → 第 28 行)`。
- `[7]` R6 给 head 加上函数名 `function downloadRetry() {`：ACCEPT，唯一组合第 19 行 → 第 28 行，含锚点整段替换，diff 正确。
- `[8][9]` 打印两份最终文件（`services.conf` 15 行、`code.js` 30 行，带行号）与三路线对比表（路线 | 定位依据 | 参数量 | 歧义处理 | 书中建议顺序），结尾 `demo 完成`。

## 观察什么

- **三类拒绝是否都带具体位置**：多处匹配报"第 4 行、第 10 行"（L315"返回位置与诊断"）、区间重叠报共享行、锚点多候选逐组报起止行（L331"把这些位置告诉模型"）。诊断能直接回答"下一次请求该怎么改"。
- **R4 第二区间按初始快照命中**：这是书中权衡的核心——批量行号编辑"统一引用同一份初始快照"（L323）对比"逐次编辑、重新读取后再定位"（L321-323，前一次编辑可能移动后续位置）。demo 内两个区间都相对同一快照、倒序应用，因此区间 [6,8] 不会因区间 [2,3] 先生效而漂移。
- **参数量对比**（结尾对比表，实跑数字）：R2 输出完整原文 old 23 + new 23 = 46 字符；R4 用 4 个行号整数 + 137 字符替换文本；R6 用 head 43 + tail 15 字符定位了 10 行区间。对应书中：old/new 路线"删除大段代码时参数会很长；空格、换行和引号的细小差异也会影响匹配"（L319），锚点路线"减少需要重复输出的原文"（L329）。
- **整体拒绝 vs 部分应用**：unique 任一 edit 失败则整批拒绝、lines 重叠则不做部分应用——对应 L333"原文定位明确，失败原因容易解释，差异也便于复核"。
- **书中建议顺序**（L333）：unique 默认首选；大段删除需要压缩参数量时，再引入首尾锚点或基于快照的行号编辑。

## 学习到了什么

**机制**（demo 实现对齐 pi 参考实现）：

- unique 路线：所有 old 对**同一份原文**匹配而非增量匹配（`pi/packages/coding-agent/src/core/tools/edit-diff.ts:334-341` 注释、`edit.ts:18-38` schema 描述 "matched against the original file, not incrementally"）；匹配 0 处/多处→文案逐字取自 `edit-diff.ts:296-316`；两两区间重叠→`edit-diff.ts:384-393`（"Merge them into one edit or target disjoint regions"）；全部通过后**按匹配位置倒序应用**保持偏移稳定（`edit-diff.ts:337-338`）；工具描述强制唯一且不重叠（`edit.ts:147`）。demo 在写盘前先算 diff、REJECT 不落盘，对应 `edit.ts:186-201` 的"先 diff 再写"次序。
- lines 路线：行号全部绑定同一次调用的初始快照，重叠即整体拒绝（chapter5.md L323），应用时行号从大到小，等价于 pi 的倒序替换语义。
- anchor 路线：每个 head 配其后最近的 tail 完成先后顺序检查，>1 组即拒绝并逐组列出起止行号（L331），函数名锚点消歧（R5→R6 的对照）。
- 工业实现与 demo 的差异：pi 在精确匹配失败后还有模糊归一化匹配链路（`edit-diff.ts:280-288` 的 fuzzy 返回、`359-361` 的 fuzzy 空间替换），demo 只做精确子串匹配；pi 处理 BOM 与 CRLF（`edit.ts:186-187` splitBom + normalizeToLF，`edit.ts:197-200` 只回写改动部分的行尾），demo 夹具固定 LF；pi 有文件变更队列做并发保护（`edit.ts:158` withFileMutationQueue）、中断检查（`edit.ts:163-167`）与受限采样（`edit.ts:151`），demo 单线程顺序执行一概省去；pi 的重复文案区分单/多条编辑两种措辞（`edit-diff.ts:296-316` 两个分支），demo 按规格统一引用带 `edits[i]` 的分支。
- 权衡与边界：unique 拿确定性、可复核性，付出"完整原文进参数"的 token 代价（L319）；行号/锚点压缩参数量，行号引入"行号属于哪个文件版本"的基准问题（L321-323），锚点介于两者之间但多候选时仍需模型补上下文（L331）。demo 的 anchor 配对采用"每个 head 配最近 tail"的简化策略，嵌套锚点（head1 < tail1 < head2 < tail2 时 h1→t2 这类跨组组合）不参与候选。

**与规格的两处偏差说明**（如实记录，非隐瞒）：

1. 规格 R3 写"区间 [2-3] 与 [4-6]→REJECT(overlap)"，但闭区间语义下这两个区间不相邻共享任何行，按书中"检查重叠区间"（L323）与 pi 的严格重叠判定（`edit-diff.ts:388`：仅 `prev.end > cur.start` 才算重叠）不应拒绝。demo 改用 **[2,4] 与 [4,6]**（共享第 4 行）来产生规格要求的 overlap REJECT，机制语义不变。
2. 规格 R1 是单条编辑，pi 在 `totalEdits===1` 时用 "the text" 措辞分支；demo 按规格明示的 `edits[i]` 形式输出（即 `edit-diff.ts:313-315` 的文案），README 在此注明差异。
