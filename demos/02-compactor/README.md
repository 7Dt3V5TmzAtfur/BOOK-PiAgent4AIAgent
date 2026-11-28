# 02-compactor —— 上下文压缩器：阈值触发、cut point 不落在 toolResult、投影不改原文（第 2 章 demo）

## 目标是什么

验证第 2 章"上下文压缩策略"的三个机制：(1) **阈值触发**——压缩发生在两次模型调用之间，按剩余预算决定时机（`ai-agent-book/book/chapter2.md` L1032；实验 2-10 策略六"超过预算的 80% 时触发压缩" L1058）；(2) **cut point 安全性**——切点必须是 user/assistant 轮次起点、绝不落在 toolResult 上，因为"保留最近几轮时，应检查工具调用与返回值是否成对"（L1036）；(3) **压缩是投影不是删除**——投影 = `[<context_summary> 摘要消息] + slice(firstKept)`，原始数组只读不动，且"历史压缩优先成批进行，避免每轮都改写同一段前缀"（L1036）。压缩的三个目的（控长度成本、整理后续决策所需知识、支持长任务推进）见 L999-1007；生产级分层压缩（归档式摘要/会话整体压缩）见 L1072-1080。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。
- **需要本地 LLM 服务**（整场 demo 共 1-2 次摘要 chat）：OpenAI 兼容 `/chat/completions`，默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。
- 无 npm 依赖、无文件/子进程操作（纯内存计算，不涉及模型生成的命令执行）。
- **回退路径**：LLM 不可用/失败/返回空时，摘要自动改为"待压缩段每条消息截前 80 字符拼接"，输出标注 `[fallback: truncation summary]`，照常退出 0。`--fallback` 参数可强制走该回退（离线学习用）。

## 后做什么

```bash
# 正常运行：LLM 写摘要
node /Users/a/Downloads/agent-book/agent-lab/demos/02-compactor/main.ts

# 强制回退：不调 LLM，用截断拼接摘要，观察回退摘要对 token 的副作用
node /Users/a/Downloads/agent-book/agent-lab/demos/02-compactor/main.ts --fallback
```

无其他参数。12 轮对话自动跑完，总时长远小于 2 分钟；若 12 轮内一次压缩都没触发、或投影后 tokens 未降到阈值以下，程序打印"配置错误"并以退出码 1 结束（构建者据此校准夹具文本长度）。

## 会得到什么结果

真实运行输出要点（2026-11-28 实际运行，退出码 0）。**当次运行的端点处于共享网关路由冷却期**（POST 返回 429 `routing_cooldown`，构建窗口内 16:04 / 16:17 / 16:32 / 16:50 / 17:18 五次间隔尝试——含一次 27 分钟完全静默后——均在冷却，换路由 id 的同款模型同样 429），两次摘要按规格走确定性回退并在输出标注 `[fallback: truncation summary]`——这正是"LLM 失败 → 回退照常退出 0"的路径；LLM 可用时摘要行会变成 ≤300 字的真摘要（见下方"观察什么"对两条路径差异的分析）：

- `[1]` 机制自检：`触发阈值 = contextWindow 2048 - reserveTokens 512 = 1536 tokens`；`estimateTokens([image])=1200（4800/4）`；`shouldCompact(1536)=false`、`shouldCompact(1537)=true`——阈值是严格大于。
- `[2]` 夹具：12 轮 × (user + assistant tool_calls + 800 字符 toolResult) = 36 条，全量 estimateTokens=2603（≈217/轮），埋 3 条关键事实。
- `[3]` 主循环逐轮打印 `原始=N条 投影tokens=X`；round 7 时 1522 ≤ 1536 不触发，round 8 时 1740 > 1536 ⚡触发：`cut=15(投影)/15(原始) 压缩段=15条 summary=959字符 [fallback: truncation summary] 投影 1740→899 tokens`；round 11 再次触发（1546 > 1536）：`cut=10(投影)/24(原始) 压缩段=10条 … 投影 1546→816 tokens`。
- `[4]` 触发点对比表：每行的压缩前 tokens / 压缩段条数 / summary 字符数 / cut(投影/原始) / 投影后 tokens（回退运行两行分别是 1740→899 与 1546→816）。
- `[5]` 投影结构：`[<context_summary> 640 字符] + transcript.slice(24) = 12 条保留消息（round 9-12）`，保留构成 `user×4 + assistant×4 + toolResult×4`、`pairsIntact=true`；并打印"关键事实在投影中直接可见 0/3（其余只以摘要形式存在——这正是要压缩的）"。
- `[6]` 原文保留验证：逐条检索 3 条关键事实在原始数组中的位置（round 1 toolResult / round 2 user / round 4 toolResult），结尾 `original messages intact: 36/36, key facts reachable: 3/3`，最后 `LLM 摘要调用 0 次；注：…走了确定性回退…` 与 `demo 完成`。
- 若 LLM 可用（摘要 ≤300 字 ≈ 90 tokens，小于回退的 240+ tokens），机制预期：第二次触发推迟到 round 12 附近、投影后 tokens 更低——触发轮次随摘要长度浮动是正常现象，退出校验只要求"≥1 次触发且投影 tokens < 1536"。

## 观察什么

- **触发精度**：round 7 的 1522 ≤ 1536 不触发、round 8 的 1740 > 1536 触发——`shouldCompact` 是严格大于（Pi compaction.ts:269 同式）。对照书 L1058 策略六的 80% 阈值（102400/128000），本 demo 是 75%（1536/2048），差额 512 是给"后续输入 + 模型输出"留的 reserve，两个数各自可调。
- **成批性**：每次触发一口气压缩 cut 之前整段（15 条 / 10 条），而不是每轮改写一点——对应 L1036"历史压缩优先成批进行，避免每轮都改写同一段前缀"；可数一数两次触发之间隔了几轮（本配置隔 3 轮），把它当"压缩频率"旋钮观察。
- **cut point 与成对约束**：cut(投影)/cut(原始) 都落在 user 消息（轮次起点）上；保留段 `pairsIntact=true`。若把 `findCutPoint` 改成逐条消息扫描，cut 就可能落在 toolResult 上——投影发给真实 API 时会直接报错（tool 消息必须紧跟其 tool_calls），这正是 L1036 那句话要防的事故。
- **摘要质量的副作用**：LLM 摘要 ≤300 字（≈90 tokens）vs 回退摘要（每条 80 字符拼接，本次运行 959/640 字符 ≈ 240/160 tokens）。回退摘要挤占投影预算：本次回退运行投影后 tokens 为 899/816、第二次触发在 round 11；LLM 路径下投影后 tokens 更低（约 744）、第二次触发预计推迟到 round 12 附近——对比同一配置下两条路径的触发轮次即可看到"摘要越大，压缩收益越小、触发越频繁"。摘要内容质量也可盯：LLM 摘要是否保住了"API 限流=60 req/min"这类关键约束（书 L1003：摘要应保留事实之间的关系、来源和未解决的问题）；回退摘要只是机械截断，前 80 字符未必截到事实，仅作占位。
- **投影 vs 原文**：投影里关键事实 0/3 直接可见，但 `[6]` 从原始数组 3/3 检回——"压缩是投影不是删除"（对应 Pi session-manager 用 firstKeptEntryId 起保留的投影方式，被省略的旧条目仍在 session 文件里）。回查代价（书 L997：删去的材料若后面用到，要花多大代价找回来）就是这条边界。

## 学习到了什么

- **机制**：压缩三个目的（L999-1007）；压缩改变前缀所以要算 KV Cache 重建成本，保留前部稳定、成批压缩（L1032-1036）；策略六的机制组合——阈值触发、批量整理、`[COMPRESSED]` 标记防重复摘要（L1058）。demo 实现了前两者；第三者以另一种形式存在：cut 之前的整段一次性离开投影，每条 toolResult 只被摘要一次，无需标记。生产级还有五类分层机制（工具结果预算控制、清理、API 层编辑、归档式摘要、会话整体压缩，L1072-1080），demo 只做了"会话整体压缩"这一层。
- **权衡**：压缩收益（投影 tokens 1740→899）vs 压缩成本（每次触发一次摘要调用 + 前缀失配后缀重算，L1032）；保留太少 → 触发频繁（churn），保留太多 → 压缩完很快再次越阈。demo 的 `KEEP_RECENT_TOKENS=512` 与 `reserveTokens` 同值，是个可以拨动的旋钮：调大它，两次触发的间隔变短；调到接近阈值（1536），会出现"每轮压缩"的极端 churn——恰好复现 L1036 要避免的反面。
- **边界**：`estimateTokens` 是 chars/4 启发式（image 按 4800 字符折算），与真实 tokenizer 有偏差；解读时按书 L1064 区分"单次请求输入 / 累计 token / 字符压缩率"三个量，别混用。demo 未处理 thinking 回传协议（书 L1038：保留的旧 thinking 可能与新前缀不匹配）；摘要是单次调用，无重试上限/熔断（书 L1078 要求生产压缩连续失败时熔断）；摘要质量依赖模型，回退摘要只是占位，不可当真摘要用。
- **Pi 对照**（工业实现 vs demo）：
  - `pi/packages/coding-agent/src/core/compaction/compaction.ts:267-270`：`shouldCompact(contextTokens, contextWindow, settings)` 同式 `contextTokens > contextWindow - settings.reserveTokens`，外加 `settings.enabled` 开关；demo 无开关。
  - `compaction.ts:276-292`：`ESTIMATED_IMAGE_CHARS = 4800`、文本/图片块折算逻辑与 demo 相同；但 token 估算粒度不同——demo 按规格"全部消息字符求和后一次 `ceil(chars/4)`"（`estimateTokens` 总和取整），Pi 是每条消息各自 `ceil` 再相加（`compaction.ts:294-311`），Pi 的逐条取整略偏保守：每条消息的取整浪费是 `ceil(chars/4) − chars/4`，字符数为整数时小数部分只能是 0/0.25/0.5/0.75，故每条最多浪费 0.75 token，**差异上界 ≈ 0.75×消息数**（实测：每条 5 字符 ×12 条 → demo=15、Pi=24、差 9，已达 n/4=3 的 3 倍；本夹具 36 条实测 demo=2603 vs Pi 风格=2610、差 7，远小于上界 27，因为 800 字符 toolResult 都整除 4、只有短消息贡献浪费）。
  - `compaction.ts:353-366`：`isCutPointMessage`——user/assistant/bashExecution 等可切、`toolResult` 返回 false；demo 更保守，只切 user 轮次起点。Pi 还支持切在 assistant 上形成 split turn（`compaction.ts:438-444` 的注释与 `493-501` 返回的 `turnStartIndex`/`isSplitTurn`），demo 为讲清"轮次起点"概念而放弃了这一灵活性。
  - `compaction.ts:448-503`：`findCutPoint` 从最新往回累积 token、达到 `keepRecentTokens` 停止、取"该位置之后最近的合法切点"；demo 同思路但按整轮累积，天然保证 tool 对成对，并额外跑 `pairsIntact` 显式校验（对应 L1036）。Pi 的切点算法作用在 session entry 上，demo 作用在消息数组上。
  - `pi/packages/coding-agent/src/core/session-manager.ts:467-476`：`buildContextEntries` 找最新 compaction entry，投影 = compaction entry（含摘要）+ `firstKeptEntryId` 起的保留条目，被摘要的旧条目只是从上下文省略、仍保存在 session 文件里——与 demo 的 `transcript + buildProjection` 同一思想；Pi 落盘为树形 session（可回溯任意历史分支），demo 是平面数组，且投影复用原消息对象（slice 不拷贝内容），验证了"不改写原文"。
  - 差异小结：Pi 的摘要提示是结构化 checkpoint（`compaction.ts:509` 起的 `SUMMARIZATION_PROMPT`，固定 Goal/Constraints/Progress 格式），demo 是自由中文摘要 ≤300 字；对与新前缀失配、无法重放的旧 thinking/reasoning，`compaction.ts` 本身不改写 thinking，撤回发生在 provider 适配层——API 以 `input_transformations` 撤回并逐请求上报（如 OpenAI 对 `prefix_mismatch` 的 reasoning 移除，`pi/packages/ai/src/api/openai-responses-shared.ts:875-895`；Anthropic 同机制诊断在 `pi/packages/ai/src/api/anthropic-messages.ts:1041-1049`），Pi 把撤回记为消息诊断与界面提示（对应书 L1038），demo 无 thinking 块；Pi 有 compaction 失败处理与设置项，demo 失败即走截断回退。
