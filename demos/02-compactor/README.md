# 02-compactor —— 上下文压缩器：阈值触发、cut point 不落在 toolResult、投影不改原文（第 2 章 demo）

## 30 秒版本

**一句话定理：压缩是投影不是删除——整批压、切点避开 toolResult、原文不动。**

```mermaid
flowchart TB
    A["逐轮估算 tokens"] --> B{"shouldCompact：tokens 大于阈值？"}
    B -->|"否"| A
    B -->|"是"| C["findCutPoint：回溯到 user 轮次起点"]
    C --> D["cut 之前整段压成一条摘要"]
    D --> E["投影 = 摘要消息 + slice(保留段)"]
    E --> F["原文数组只读不动"]
```

开始前你需要知道的 3 件事：

- 压缩发生在两次模型调用之间，时机按剩余预算与任务进度定（chapter2.md L1032）。
- 保留最近几轮时，应检查工具调用与返回值是否成对（chapter2.md L1036）。
- 实验 2-10 策略六：超预算 80% 触发，处理过的结果加 `[COMPRESSED]` 标记（chapter2.md L1058）。

## 先做什么

- Node ≥ 23.6（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。
- 需要本地 LLM 服务：整场 demo 共 1-2 次摘要 chat。默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。
- 无 npm 依赖、无文件/子进程操作（纯内存计算，不涉及模型生成的命令执行）。
- 回退路径：LLM 不可用、失败或返回空时，摘要改为「每条消息截前 80 字符拼接」。输出标注 `[fallback: truncation summary]`，照常退出 0。`--fallback` 可强制走回退（离线学习用）。

## 后做什么

```bash
# 正常运行：LLM 写摘要
node /Users/a/Downloads/agent-book/agent-lab/demos/02-compactor/main.ts

# 强制回退：不调 LLM，观察截断摘要对 token 的副作用
node /Users/a/Downloads/agent-book/agent-lab/demos/02-compactor/main.ts --fallback
```

无其他参数。12 轮对话自动跑完，总时长远小于 2 分钟。若一次压缩都没触发、或投影后 tokens 未降到阈值以下，程序报「配置错误」并以退出码 1 结束。

## 会得到什么结果

2026-11-28 真实运行（退出码 0）。端点整场处于路由冷却期（五次间隔尝试均 429），摘要走确定性回退；LLM 可用时摘要变为 ≤300 字真摘要。

```text
[1] 触发阈值 = 2048 - 512 = 1536
    shouldCompact(1536)=false、shouldCompact(1537)=true（严格大于）     ← [a]
[2] 夹具：12 轮 × 3 条 = 36 条，全量 estimateTokens=2603，埋 3 条关键事实
[3] round 8：1740 > 1536 ⚡触发
    cut=15(投影)/15(原始)，落在 user 轮次起点                          ← [b]
    summary=959 字符 [fallback]  投影 1740→899 tokens                  ← [c]
    round 11：1546 > 1536 ⚡  cut=10/24  投影 1546→816 tokens           ← [d]
[4] 触发点对比表：两行 1740→899、1546→816
[5] 投影 = [<context_summary> 640 字符] + slice(24)，12 条保留消息
    保留 user×4 + assistant×4 + toolResult×4，pairsIntact=true         ← [e]
    关键事实在投影中直接可见 0/3（其余只以摘要形式存在）                 ← [f]
[6] original messages intact: 36/36, key facts reachable: 3/3          ← [g]
demo 完成
```

数字稳定性：触发轮次与投影 tokens 随摘要长度浮动——LLM 真摘要更短，第二次触发预计推迟到 round 12 附近；退出校验只要求 ≥1 次触发且投影 tokens < 1536。解读时按 L1064 区分单次请求输入、累计 token、字符压缩率三个量。

## 观察什么

- 看输出 [a]：1522 不触发、1537 才触发，判据是严格大于。本 demo 阈值 75%，书为 80%（L1058）；差额 512 是给后续输入与输出留的 reserve。
- 看输出 [b]：cut(投影)/cut(原始) 都落在 user 轮次起点。切到 toolResult 上会拆散 tool_calls 成对性，真实 API 直接报错（L1036）。
- 看输出 [c]：投影 1740→899，收益过半。代价是摘要调用一次，加失配后缀重算（L1032）。
- 看输出 [d]：两次触发隔 3 轮，每次整批压缩 cut 之前整段。成批进行避免每轮改写同一段前缀（L1036）。KEEP_RECENT_TOKENS 调大则间隔变短，调到接近阈值会每轮压缩（churn）。
- 看输出 [e]：保留段成对完整。回退摘要挤占预算（959 字符 ≈ 240 tokens）；LLM 摘要更省，触发会更少。
- 看输出 [f]：关键事实 0/3 直接可见，只剩摘要形式。LLM 摘要应保留事实间关系与未解决问题（L1003）——盯它是否保住「API 限流=60 req/min」这类约束；回退摘要只是机械占位。
- 看输出 [g]：原文 36/36 完整、事实 3/3 可检回。压缩是投影不是删除，回查代价是这条边界（L997）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 阈值判断 | tokens > window - reserve，严格大于 | shouldCompact 同式，外加 enabled 开关 | demo 无开关，教学最小化 |
| token 估算 | 全部消息求和后一次 ceil(chars/4) | 每条消息各自 ceil 再相加，略偏保守 | 差异上界 ≈ 0.75 × 消息数 |
| 切点选择 | 只切 user 轮次起点 + pairsIntact 校验 | isCutPointMessage 允许 assistant，支持 split turn | demo 为讲清轮次起点放弃灵活性 |
| 投影重建 | slice + 摘要消息，复用原消息对象 | 最新 compaction entry + firstKeptEntryId 重建 | 同一思想；Pi 落盘树形 session 可回溯 |
| 摘要 | 自由中文 ≤300 字，失败走截断回退 | SUMMARIZATION_PROMPT 固定 Goal/Constraints/Progress | 结构化 checkpoint 更可控 |
| thinking 回传 | 未处理（无 thinking 块） | 不改写 thinking，撤回由 provider 适配层上报 | demo 未涉及该协议（L1038） |
| 生产分层 | 只做「会话整体压缩」一层 | compaction 另有失败处理与设置项 | 生产还需预算控制/清理/API 层编辑/归档摘要（L1072-1080） |

出处：书 chapter2.md L997、L999-1007、L1003、L1032、L1036、L1038、L1058、L1064、L1072-1080；Pi compaction.ts:267-270、:276-292、:294-311、:353-366、:438-444、:448-503、:493-501、:509、session-manager.ts:467-476、:546、openai-responses-shared.ts:875-895、anthropic-messages.ts:1041-1049。
