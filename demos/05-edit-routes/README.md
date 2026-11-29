# 05-edit-routes —— 编辑三路线消歧

## 30 秒版本

**定理**：三条路线用不同定位法消歧；失败都报位置，文件保持原样。

```mermaid
flowchart LR
    A["一次编辑请求"] --> B["① old/new 唯一匹配"]
    A --> C["② 快照行号区间"]
    A --> D["③ 首尾锚点"]
    B --> B1{"对同一份原文唯一命中？"}
    C --> C1{"区间互不重叠？"}
    D --> D1{"head→tail 组合唯一？"}
    B1 -- "0 处/多处" --> F1["拒绝：报匹配位置"]
    C1 -- "共享行" --> F2["拒绝：整批不应用"]
    D1 -- "多候选" --> F3["拒绝：逐组报起止行"]
    B1 -- "唯一" --> OK["通过：倒序应用，偏移稳定"]
    C1 -- "不重叠" --> OK
    D1 -- "唯一" --> OK
```

**开始前你需要知道的 3 件事**

- old/new 唯一匹配：无匹配或多处匹配返回位置与诊断，文件不动（chapter5.md L315）。
- 批量行号编辑统一引用同一份初始快照，由工具检查重叠区间（chapter5.md L321-323）。
- 首尾锚点先验两段原文先后顺序，多候选逐组报告，可加函数名消歧（chapter5.md L329-331）。

## 先做什么

- Node ≥ 22.18 直接运行 TS（本 demo 在 v26.4.0 验证）；只用 `node:fs`/`node:path`，零第三方依赖。
- 无需本地 LLM 与网络：纯确定性脚本，任何环境可直接跑。

## 后做什么

```bash
node agent-lab/demos/05-edit-routes/main.ts
```

- 每次运行先 `rm -rf` 重建 `sandbox/`（夹具 services.conf、code.js 在其中生成），写盘限制在 sandbox/ 内。
- 全程约 0.1 秒，无可选参数。规格写 `main.mjs`，按平台约定实现为 `main.ts`。

## 会得到什么结果

```text
# 输出要点节选（2026-11-28 实跑，exit 0，两次运行逐字节一致；「← [x]」为本 README 标注，非 demo 输出）
[2] [editor-unique] R1 oldText "timeout = 30" → REJECT: Found 2 occurrences … must be unique   ← [a]
    匹配位置: 第 4 行、第 10 行（文件保持原样）
[3] R2 oldText "[download]\ntimeout = 30" → ACCEPT：diff 只改 [download] 小节，[upload] 的同文本不受影响  ← [b]
[4] [editor-lines] R3 区间 [2,4] 与 [4,6] → REJECT: …overlap…共享 第 4 行…no partial apply      ← [c]
[5] R4 区间 [2,3] 与 [6,8] → ACCEPT：倒序应用，第二个行号基于初始快照仍正确                      ← [d]
    diff：替换分别落在初始快照第 2-3 行、第 6-8 行（downloadRetry 中同源码行 21-23 未动）
[6] [editor-anchor] R5 → REJECT: Found 2 head→tail combinations
    候选区间: (第 5 行 → 第 14 行)、(第 20 行 → 第 28 行)                                       ← [e]
[7] R6 head 加函数名 function downloadRetry() { → ACCEPT：唯一组合 第 19 行 → 第 28 行           ← [f]
[8] 两份终态文件（services.conf 15 行、code.js 30 行）+ 三路线对比表（定位依据/参数量/歧义处理）  ← [g]
[9] demo 完成
```

数字稳定性：纯确定性脚本，重跑逐字节一致；参数量为夹具实算值（见 [g] 条）。

## 观察什么

- 看输出 [a][b]：多处匹配报"第 4 行、第 10 行"且文件不动；补上 `[download]` 上下文后只改一处。诊断直接回答下一轮怎么改（chapter5.md L315）。
- 看输出 [c][d]：重叠整批拒绝，不重叠则两区间都按同一初始快照应用。行号不随后续编辑漂移（chapter5.md L323）。
- 看输出 [e][f]：R5 的两个候选组合被逐组报出，R6 加函数名后唯一。锚点压缩参数量，歧义靠更长锚点消解（chapter5.md L331）。
- 看输出 [g]：参数量对比——R2 要复制 46 字符原文，R4 用 4 个行号整数+137 字符替换文本，R6 用 head 43+tail 15 定位 10 行。对应书中参数量权衡（chapter5.md L319/L329）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 唯一性基准 | 所有 old 对同一份原文匹配，非增量 | edit-diff.ts:334-341 注释；edit.ts:18-38 "matched against the original file, not incrementally" | 增量匹配会让位置漂移、难复核 |
| 拒绝文案 | 0 处/多处文案逐字沿用，REJECT 不落盘 | edit-diff.ts:296-316 两分支（demo 取 :313-315）；先 diff 再写 edit.ts:186-201 | 教学统一单段，取其一 |
| 重叠与应用 | 共享行即整批拒绝；通过后按匹配位置倒序应用 | edit-diff.ts:384-393（:388 仅 prev.end > cur.start 算重叠）；倒序替换 :337-338 | 语义一致，同为保偏移稳定 |
| 工程兼容层 | 只做精确子串匹配，单线程顺序执行 | 模糊归一化链路 edit-diff.ts:280-288、:359-361；BOM/CRLF edit.ts:186-200；变更队列 :158、中断检查 :163-167、受限采样 :151、描述强制唯一 :147 | demo 夹具固定 LF、无并发，省兼容层 |

边界与规格偏差：anchor 用"每个 head 配最近 tail"的简化，跨组嵌套组合不参与候选；规格 R3 写 [2-3]/[4-6]，闭区间语义下不重叠，demo 改用 [2,4]/[4,6]（共享第 4 行）触发 overlap REJECT，机制不变；规格 R1 是单条编辑，demo 用 edits[i] 文案。

出处：书 `chapter5.md` L305-335（L315、L317、L319、L321-323、L329-331、L333）；Pi `pi/packages/coding-agent/src/core/tools/edit-diff.ts:296-341`、`edit-diff.ts:280-288、:359-361、:384-393`、`edit.ts:18-38、:147、:151、:158、:163-167、:186-201`。
