# 08-sft-export — 会话 JSONL 活跃分支重建并导出 SFT 训练样本

## 目标是什么

验证书中"生产轨迹→训练数据"管线里最前端的一步：给一份带分叉的会话 JSONL（树形 `parentId` 结构），先重建**活跃分支**（文件最后一条 entry 为叶子，沿 `parentId` 回溯到根），把活跃路径上的消息投影成 OpenAI 格式的 `{"messages":[...]}` SFT 样本，并把不在叶子路径上的兄弟分支消息与非 message entry 排除掉。
出处：`ai-agent-book/book/chapter8.md` L368-376（§SFT 数据合成：从示范到可训练轨迹；L372"生产案例→任务模板→合成实例→**多条候选轨迹**→任务与轨迹验证→训练数据"）、L50-52（§SFT：从示范学习回答与行动；L52"一条工具调用示范包含用户查询、工具定义和期望调用"）。

## 先做什么

- **Node ≥ 23.6**（类型剥离默认开启，`node main.ts` 直接运行；本机验证于 Node v26.4.0，旧版本未实测）。类型剥离自 v23.6.0 / v22.18.0 起默认启用（nodejs.org/api/typescript.html 版本史：「v23.6.0, v22.18.0 — Type stripping is enabled by default」）；v22.6–v22.17 需显式 `node --experimental-strip-types main.ts`，直接运行会报 `Unknown file extension ".ts"`；v22.0–22.5 及更早版本无类型剥离支持，需先手工去类型注解转 `.mjs`。旧版边界行为系上游文档口径，本机仅 v26.4.0 无法实测。此口径与仓内 01-loop/03-rag/04-guardrails/05-orchestration 等 README 一致。无构建步骤。
- **无需本地 LLM 服务**（本 demo 零网络、零随机、零时间依赖；fixture 时间戳全部固定）。
- 目录内已自带夹具 `fixture/session.jsonl`（11 行：1 条 session 头 version=3 + 10 条 entry，含一个分叉：分支 A 收尾 e4 与活跃分支 B，外加一条非 message 干扰项 e6 `model_change`）。

## 后做什么

```bash
cd agent-lab/demos/08-sft-export
node main.ts
```

无参数。运行后在 demo 目录写出 `sft.jsonl`（一行一个样本）。

## 会得到什么结果

真实运行输出（exit 0）要点：

- `[1]` 11 行 = 1 session 头（version=3，对照 pi `CURRENT_SESSION_VERSION=3`）+ 10 条 entry；
- `[2]` `leaf=e9 (last entry in file)` → 回溯得活跃分支 B：`e0 → e1 → e2 → e3 → e5 → e7 → e8 → e9`；打印 `active path: 9/10 entries (session header root + 8 entries)`；排除清单 `e4 (message on sibling branch, off leaf path)` 与 `e6 (non-message entry: model_change)`；
- `[3]` messages 顺序 `system → user → assistant(tool_calls) → tool → user → assistant(tool_calls) → tool → assistant`；角色计数 `system=1 user=2 assistant=3 tool=2`；assistant 纯工具调用时 `content:null`、末条纯文本回复省略 `tool_calls` 字段；
- `[4]` `tool pairing check: PASS (call_1, call_2)`——每条 `role:"tool"` 的 `tool_call_id` 都命中更早 assistant 消息中尚未配对的 tool_call；
- `[5]` 分支 A 收尾回复（e4"ORDER-1001 已发货。"）未出现在样本中：PASS（活跃分支选择正确）；
- `[6]` `wrote sft.jsonl: 1 sample (8 messages)`，结尾打印 `demo 完成`。

`sft.jsonl` 实测恰 1 行，`messages` 8 条，与上述顺序一致。

## 观察什么

- **leaf 选择决定一切**：改动"文件最后一条 entry"就换掉整条活跃分支。把 e9 的 `parentId` 指回 e4（分支 A）再运行，样本里的 ORDER-2002 轮次会整体消失——对照书中"多条候选轨迹→任务与轨迹验证→训练数据"（L372）：活跃分支选择是轨迹验证结论的最简编码。
- **排除清单的两类条目**：e4（叶子路径之外的兄弟分支消息）与 e6（非 message entry）。前者是数据取舍，后者是投影边界——`model_change` 影响运行时状态但不进 `messages`。
- **tool 配对断言**：故意把 e8 的 `toolCallId` 改成 `call_9` 重跑，程序以退出码 1 拒绝导出——孤儿工具结果会污染训练样本（模型学会"凭空拿到结果"）。
- **loss 位置的暗示**：样本里只有 assistant 的 `content`/`tool_calls` 是监督目标，system/user/tool 都是上下文（书中 L54 loss masking；本 demo 只组织数据，不训练）。
- **计数口径**：`9/10` 中 9 = 8 条 leaf-path entry + session 头（根节点），10 = 文件 entry 数；排除 e4、e6 两条后恰好闭合（10-8=2）。

## 学习到了什么

- **机制**：会话 JSONL 是树不是列表。pi 用 `buildSessionPath`（`pi/packages/coding-agent/src/core/session-manager.ts:390-416`）从叶子沿 `parentId` 回溯并 `reverse`，未传 leafId 时默认 `leaf ??= entries[entries.length - 1]`——demo 第 2 步逐行复刻该行为。分叉处（e3 之下）e4 与 e5 是兄弟，选了 e9 当叶子，分支 A 的整条尾巴就从上下文里消失，但**仍留在文件里**，这是可审计的重试痕迹。
- **投影边界**：pi 的 `sessionEntryToContextMessages`（`session-manager.ts:439-466`）并不"只投影 message"——它在 `message`（L440-451）之外，还把 `custom_message`（L453-457）、`branch_summary`（L458-460）与 `compaction`（L461-464）三类非 message entry 转成上下文消息，落到 `return []`（L465）的是未识别的类型与无 `summary` 的 branch_summary（L458 分支条件带 `&& entry.summary`）。demo 只保留 message、把 e6 记入排除清单，是对本夹具的简化：夹具里唯一的非 message entry 是 `model_change`，它不在 `sessionEntryToContextMessages` 的投影清单中，走的是另一条旁路——pi 在 `getSessionContextSettings`（`session-manager.ts:418-433`）读它恢复"当前模型"，即影响会话状态的元数据进运行时状态而非对话消息。边界提示：若夹具换成含 compaction/branch_summary/custom_message 的真实会话，demo 的"只留 message"过滤会与 pi 的投影结果不同（如 pi 会把 compaction 摘要作为上下文消息注入，demo 则直接丢弃）。
- **与工业实现的差异**：① pi 显式声明"session 文件不做校验解析，旧版本/fork/手改文件可能有 null content"（声明见 `session-manager.ts:442-443` 注释，null content 容错分支在 `:444-450`），demo 对未知 role 直接 fail 退出 1，工业实现要宽容得多；② pi 从活跃路径恢复的还有 compaction（`session-manager.ts:468` 起的 compaction-aware 路径，按 `firstKeptEntryId` 保留被压缩后仍需的 entry），demo 的夹具没有 compaction，回溯是纯 parentId 链；③ 头部协议对齐 pi `SessionHeader`（`session-manager.ts:43-50`）与 `CURRENT_SESSION_VERSION=3`（`session-manager.ts:41`）。
- **权衡**：SFT 只学"输入→期望输出"中被标为示范的 token（L50-52、L54 的 loss masking），所以组织样本时必须先决定"哪些轨迹算合格示范"。demo 直接弃掉分支 A 是最简形式；书中 L376 给出更完整的用法——合格的示范也可以是"含诊断和修复的完整过程"，失败记录可改造成偏好对（DPO 的 rejected）或恢复任务，分支 A 不该被当垃圾丢掉，而是换个角色进入数据集。这也划出边界：本 demo 产出的是"顺利轨迹"样本，不是偏好对数据。
- **入口说明**：规格允许 `run.js/run.py`，本 demo 按 agent-lab 统一约定取 `main.ts`（erasable TS，`node main.ts` 直接运行）；逻辑与规格步骤一一对应。
