# Pi 源码导读路线

> 面向 agent-lab 学习者的"定点对照"手册：学完每章 demo 后，按本手册去读 Pi 对应实现。所有 `文件:行号` 均取自 `notes/mapping.md` 与各 demo README 的 Pi 对照段（2026-11-28 已两轮核对；Pi 快照在 `/Users/a/Downloads/agent-book/pi/`）。凡手册未给行号的文件（文件级引用），表示只做定性浏览、不进行段细读。

## 单章学习动线

本手册是这条动线中「读 Pi」那一步的地图；整章动线如下，以第 1 章为例：

1. **读章**：`../ai-agent-book/book/chapter1.md` 的本章核心节（带 1~2 个读前钩子，见各章节头），10~20 分钟。
2. **跑 demo**：`node demos/01-loop/main.ts`，对照 README 的输出样例与标注观察，5 分钟。
3. **读 Pi**：按本手册第 1 节的阅读顺序定点读，15~30 分钟。
4. **写笔记**：`notes/_TEMPLATE.md` 八段逐段填写（末尾有填好的第 1 章示例，写之前先读它对照标准），20~30 分钟。
5. **自测**：`notes/quiz/ch01.md` 三题，先答后翻（提示 → 答案要点，对照逐条打勾），5 分钟。
6. **复习**：`notes/review-checklist.md` 第 1 章那一行填上今天日期，1 分钟。

- 合计约 60~90 分钟/章，一天一章；③的时长按「约 200 行核心段 10 分钟」粗估，只算读源码。
- ②③⑤的顺序不可换：先亲手跑、再读工业实现、最后自测提取——先跑过 demo 再读 Pi，效率最高。
- 读到哪一步卡住就回上一步：自检问题答不出就停下重读，每个问题都能从对应行段直接得到答案，不需要发挥。

另有三条贯穿全书的约定：

- 观察点编号（如 [b]）的定义都在对应 demo README 的「观察什么」段，跑 demo 与读行段时对号入座。
- 笔记 ④ 每章至少填 3 条「Pi 的做法 vs 你 demo 的做法」差异。
- 行号对应 2026-11-28 的 Pi 快照；上游漂移后，按行段里的函数名、注释原句搜索定位，别按行号硬找。

以下各节是第③步的地图，每章节头的「读前钩子」服务于第①步；进任何源码前仍先读 `packages/coding-agent/docs/how-pi-works.md`（49 行，见下节）。

## Pi 包地图：分层与构建顺序

构建顺序即根 `package.json` 的 `build` script 链（`build:offline` 同序）。带 ★ 的是本书相关包；灰底是与本书无关、可不读的包。

```mermaid
flowchart TB
    TELEMETRY["telemetry<br/>遥测契约（不读）"]
    SCHEMA["schema<br/>JSON Schema 校验 + coerce<br/>★第 4 章"]
    CHORD["chord<br/>跨进程对象运行时（durable 底座，不读）"]
    TUI["tui<br/>终端 UI 库（不读）"]
    CODEMODE["codemode<br/>QuickJS 脚本执行器<br/>★第 5 章"]
    MCP["mcp<br/>MCP 客户端与命名<br/>★第 4 章"]
    AI["ai<br/>多厂商 LLM API<br/>★第 2/5/8 章"]
    DURABLE["durable<br/>持久化任务运行时<br/>★第 4/6 章"]
    ENV["env<br/>执行环境隔离（不读）"]
    AGENT["agent<br/>Agent 循环与工具运行时<br/>★第 1/2/4/6 章"]
    CODING["coding-agent<br/>编码 Agent 组装层<br/>★第 2/3/5/8/9 章"]
    EVALS["evals<br/>vitest 评估 harness<br/>★第 7 章（不在主链，根 package.json 单独跑）"]

    TELEMETRY --> SCHEMA --> CHORD --> TUI --> CODEMODE --> MCP --> AI --> DURABLE --> ENV --> AGENT --> CODING
    CODING -.->|被隔离包装| EVALS

    classDef core fill:#dbe9ff,stroke:#2b6cb0,color:#1a365d
    classDef skip fill:#ececec,stroke:#999,color:#666
    class SCHEMA,CODEMODE,MCP,AI,DURABLE,AGENT,CODING,EVALS core
    class TELEMETRY,CHORD,TUI,ENV skip
```

- 链上顺序是构建顺序：telemetry → schema → chord → tui → codemode → mcp → ai → durable → env → agent → coding-agent。上游不依赖下游，读 agent/coding-agent 不需要先啃底座。
- evals 不在主链里，由根 `package.json` 的 `eval` script 以 workspace 方式单独进入。
- 可不读的四个包：telemetry（遥测契约）、chord（对象运行时）、tui（除非做交互界面）、env（执行环境隔离）。别把它们当入口。

---

## 开读前：把 how-pi-works.md 整篇过一遍

`pi/packages/coding-agent/docs/how-pi-works.md` 全文仅 49 行，是 Pi 作者自己写的架构地图（约 10 分钟）。各节对应关系：

- 开头两段：session 是什么、消息与事件构成**树**、活动分支供历史——第 8 章轨迹格式的根。**要能回答**：为什么 Pi 的历史是"一条路径"而不是一个数组？
- Agent loop 节：一次 turn 的定义与 steering/follow-up 时机——第 1、6 章总纲。
- Context 与 Sessions 节：system prompt 的组成、压缩是"插入摘要条目而原条目留在树里"、JSONL 落盘每 entry 指向父——第 2、8 章的总依据（08-sft-export 观察 [a] 的 Pi 侧出典）。
- Interfaces / Extensions and resources / Trust and permissions 三节：知道有这些层即可，不必细读——纪律第 2 条会拦住你想进 interactive 模式的冲动。

之后每章不再重复读它，只按行段定点进。

---

## 第 1 章：Agent 三要素与 ReAct 循环

**读前钩子**：读 §ReAct 循环前先看 01-loop 的 30 秒版本——为什么轮 2 打印 messages=6 而不是 7？停止条件靠什么字段？

**Pi 侧主角**：`pi/packages/agent/src/agent-loop.ts`（952 行）——全书引用密度最高的单个文件，第 1、2、4、6 章都会回到它。

**阅读顺序**

1. `pi/packages/coding-agent/docs/how-pi-works.md:9-13`（5 行，约 3 分钟）——重点：Pi 对"一轮"的定义：请求由 system prompt、活动分支历史与工具定义组装；一次回复+工具执行=一 turn；steering 在当前轮末进入、follow-up 在 agent 停止后进入、中止把排队消息退回编辑器。**要能回答**：steering 与 follow-up 各在什么时机进入循环？01-loop 的 for 循环缺的是哪一条？
2. `pi/packages/agent/src/agent-loop.ts:172-330`（约 160 行，约 8 分钟）——重点：runLoop 双 while 骨架——轮初取 steering 在 :184-185；stopReason 分流在 :254 与 :276-281；批量执行与结果逐条回填在 :267-287；停止点取 followUp 在 :310-317。**要能回答**：runLoop 为什么是双 while？内层与外层的继续条件各是什么？
3. `pi/packages/agent/src/agent-loop.ts:276-281` 与 `:500-506`（约 12 行，约 4 分钟）——重点：stopReason=length 时整批 tool calls 判失败，错误文案直接写"输出被 token 上限截断、参数可能不完整，请带完整参数重发"。**要能回答**：为什么截断消息里的调用一个都不能执行，而不是"能解析的就执行"？
4. `pi/packages/agent/src/agent-loop.ts:397-406`（10 行，约 3 分钟）——重点：请求发出前上下文过两道转换：transformContext（AgentMessage→AgentMessage，压缩/扩展在这一层）再 convertToLlm（→厂商协议格式）。**要能回答**：上下文消融（删工具结果/删历史）应该改哪一道转换，为什么不该改循环本身？

**demo 联动点**

- 跑 `01-loop`：观察 [a][c]（messages 2→6 条，每轮全量重发）、[b]（按 tool_call_id 回填）、[d]（无 tool_calls 即停）——对照第 1、2 步。
- 跑 `02-ablation`：观察 [b]（无工具定义即 0 次调用）、[c][f]（两种裁剪都发生在请求组装层）——对照第 4 步。
- 跑 `03-harness-loop`：观察 [a][c][e]（约束放行/纠正分派/完成验证拦截）——对照 :184-185、:295-301（finishTurn 可判 end/continue）、:310-317。

**差异素材（供笔记 ④）**：demo 用 for 循环五步 vs Pi 双 while（中途注入）；demo 只看 tool_calls 停止 vs Pi stopReason 三态参与控制；demo 平面数组全量重发 vs Pi 树形 session 活动分支；demo 无参数校验 vs Pi 校验＋顺序/并行调度＋可终止。

**预计时长**：3+8+4+3 ≈ 20 分钟；加回跑三个 demo 合计约 30~35 分钟。

---

## 第 2 章：上下文工程——前缀稳定、Skills、压缩

**读前钩子**：读章前先看两个 30 秒版本——02-kv-cache：两组 prompt_tokens 合计同为 15301（差 0），B 组为什么还是慢 +902 ms？02-compactor：1537 才触发压缩、且压缩后原文仍 36/36 可回查——"投影不是删除"是什么意思？

**Pi 侧主角**：agent 包的 declareToolChanges ＋ coding-agent 包的 skills / compaction / session-manager。

**阅读顺序**

1. `pi/packages/agent/src/agent-loop.ts:332-384`（约 55 行，约 6 分钟）——重点：declareToolChanges 文档注释（:333-341）写明设计——`context.tools` 是运行时能执行的集合，而"模型能调什么"由 transcript 里的 system 消息声明，差值每次请求前写成 toolsAdded/toolsRemoved（插入位置 :368-371）。**要能回答**：工具集变化为什么写成 transcript 里的 system 消息，而不是只改本次请求的 tools 数组？（提示：replay 时要能重建出同一工具集。）
2. `pi/packages/coding-agent/src/core/skills.ts:67-77` 与 `:92-127`（约 60 行，约 6 分钟）——重点：Skill 只有 name/description/filePath 等元数据；校验（name 字符集与连字符规则、description 必填且 ≤1024）产出 diagnostics 数组而非抛异常。**要能回答**：Pi 校验 skill 失败为什么"报告不拦截"？（对照 02-skills-loader 的 validate()：只报告，失败也能继续跑。）
3. `pi/packages/coding-agent/src/core/skills.ts:358-383`（约 28 行，约 4 分钟）——重点：formatSkillsForPrompt 只渲染 `<name>/<description>/<location>` 三行，指令是"任务匹配描述时用 read 工具加载文件"。**要能回答**：system prompt 里每个 skill 占多少信息？正文从哪条路径进来？
4. `pi/packages/coding-agent/src/core/compaction/compaction.ts:267-270`、`:294-311` ＋ `pi/packages/coding-agent/src/core/session-manager.ts:467-476`、`:546`（约 50 行，约 8 分钟）——重点：shouldCompact 判据是 `contextTokens > contextWindow - reserveTokens`（严格大于，reserve 留给后续输入输出）；buildContextEntries 用"最新 compaction entry + firstKeptEntryId"重建上下文条目列表；buildSessionProjection 是投影入口。**要能回答**：压缩后旧条目去哪了？为什么"回查原文"永远是可能的？

**demo 联动点**

- 跑 `02-kv-cache`：观察 [d][e]（失配后延迟上升、cached_tokens 下降）——对照第 1 步：Pi 把工具变化追加在历史尾部，正是为了不动前缀。
- 跑 `02-skills-loader`：观察 [b][d][f]（目录固定成本/正文按选中加载/常驻量压到 10%）——对照第 2、3 步。
- 跑 `02-compactor`：观察 [a]（触发判据严格大于）、[b]（cut 落在 user 轮次起点）、[g]（原文 36/36 可回查）——对照第 4 步。
- 选读 `02-injection-boundary`：观察 [c][d]（G3 拦截、伤害面差值）——Pi 侧对照是 `core/extensions/types.ts:173-174`（confirm）与 `:546`、`:548-557`（ToolAnnotations 分级信号）。

**差异素材（供笔记 ④）**：demo 每轮重排 tools vs Pi 把差值写成系统消息追加；demo 目录自渲染 vs Pi 渲染 `<skill>` 标签含 location、正文留在工具轨迹里按需 read；demo slice＋摘要消息投影 vs Pi"最新 compaction entry＋firstKeptEntryId"重建、原始条目永不改写。

**预计时长**：6+6+4+8 ≈ 25 分钟；加回跑合计约 35 分钟。

---

## 第 3 章：用户记忆与知识库——Pi 无对应实现

**读前钩子**：读章前先看两个 30 秒版本——03-rag：BM25 前三 c3/c9/c11，RRF 融合后为什么变成 c3/c4/c5？03-memory：UPDATE 覆盖后旧值整体入 history、活跃库查不到，换来的是什么、代价是什么？

> Pi 没有记忆系统，也没有 RAG/向量检索子系统。它对"知识"的全部接入是文件系统：AGENTS.md 类上下文文件＋按需加载的 skill 正文——正是书 ch3 §文件系统范式（L544-570）所说的范式的最小实现。本章"阅读顺序"改为**读什么替代材料**。

**替代材料**

1. `pi/packages/coding-agent/docs/how-pi-works.md:19-21`（3 行，约 5 分钟）——重点：system prompt 由基础指令＋发现的上下文文件构成，请求还携带工具定义与 skill 描述；skill 全文按需加载；扩展可增改上下文。**要能回答**：哪些内容常驻、哪些按需加载？Pi 为什么把"知识"做成文件而不是数据库？
2. `pi/packages/coding-agent/src/core/resource-loader.ts:214-233`（20 行，约 5 分钟）——重点：loadContextFileFromDir 按固定文件名候选序（AGENTS.override.md → AGENTS.md → CLAUDE.md …）用 existsSync 逐个试，读到的就是生效的。**要能回答**：Pi 怎么决定"哪个上下文文件生效"？这个选择为什么完全不需要模型或检索参与？
3. `pi/packages/coding-agent/src/core/resource-loader.ts` 文件级浏览（1327 行，只看导出函数名与文件头，约 10 分钟）——重点：确认整个文件里没有嵌入、分块、BM25、记忆写入，只有路径解析、优先序、读取。**要能回答**：Pi 的"知识接入"总共几种形态？你 demo 里写的分块/RRF/冲突操作集，Pi 侧的对应物分别是什么（没有，还是文件名优先序）？

**demo 联动点**

- 跑 `03-rag`：观察 [a][b][e]（DF 决定词价值/词频饱和与长度归一化/RRF 抹平分差）——Pi 无对应：BM25 与 RRF 是你手写的，Pi 把检索交回文件系统。
- 跑 `03-agentic-rag`：观察 [c][d][e]（单轮检索拿旧条款/按上轮返回改写查询/预算拦截）——Pi 无对应；Pi 的"多轮检索"形态是模型用 read/grep 自己翻文件。
- 跑 `03-memory`：观察 [d][c]（UPDATE 覆盖旧值/旧值整体入 history）——Pi 无对应：Pi 没有记忆写入，冲突处理发生在你 demo 的操作集里。

**差异素材（供笔记 ④）**：Pi 无记忆写入（无 ADD/UPDATE/DELETE，只有上下文文件加载）；Pi 无 BM25/RRF/嵌入，知识=文件；Pi 的"多轮检索"=模型用 read/grep 按需翻文件，无检索预算护栏（03-agentic-rag 的次数拦截是书的方法论）。

**预计时长**：5+5+10 ≈ 20 分钟。本章最短——缺的不是时间，是"Pi 里真的没有"这个结论本身。

---

## 第 4 章：工具——ACI、校验、MCP、幂等

**读前钩子**：读章前先看两个 30 秒版本——04-tool-pipe：模型发 "42" 给 integer 参数为什么被放行还留转换轨迹，发 "abc" 却被点号路径错误拦下？04-mcp：协议名 echo 与注册名 mcp__demo__echo 为什么分两个命名空间，get-weather 2 这类名字替换后撞名了怎么办？

**Pi 侧主角**：agent 包的 AgentTool 接口 ＋ ai 包的校验层 ＋ mcp 包 ＋ durable 包的工具意图层。

**阅读顺序**

1. `pi/packages/agent/src/types.ts:478-511`（34 行，约 6 分钟）——重点：AgentTool 接口全貌——execute(toolCallId, params, signal, onUpdate) 四参；outputSchema 声明 structuredContent；:501-502 的 `replay: "never" | "safe"`（"效果意图已存在但结果未知"的恢复策略）；executionMode 串行/并行。**要能回答**：execute 第一个参数为什么是 toolCallId？replay 字段承诺的是什么场景下的什么行为？
2. `pi/packages/ai/src/utils/validation.ts`（文件级约 70 行）＋ `pi/packages/schema/src/coerce.ts` 文件头注释（约 20 行，合计约 8 分钟）——重点：validation.ts 的 WeakMap 按 schema 对象缓存编译好的 validator（注释原话：工具 schema 长命）；先 coerce 再校验，错误按点号路径报出（路径转换在 :20-28、错误信息在 :64-66）；coerce.ts 头注释列出三遍转换规则（可选属性 null 丢弃→TypeBox 式结构转换→Ajv 式原始类型转换）。**要能回答**：模型发 `"42"` 给 number 参数时 Pi 怎么处理？validator 为什么必须按 schema 缓存？
3. `pi/packages/mcp/src/naming.ts`（44 行文件级）＋ `pi/packages/coding-agent/src/core/mcp-servers.ts:61`（约 6 分钟）——重点：createMcpToolName 生成 `mcp__<server>__<tool>`，非 `[A-Za-z0-9_]` 一律转 `_`，64 字符上限＋sha256 前 8 位后缀解撞名；McpExposure 四模式 codemode/deferred/direct/hidden。**要能回答**：两个不同服务器的同名工具为什么不会互相覆盖？deferred 与 codemode 两种"按需暴露"差在哪（模型直接调用 vs 脚本内 searchTools）？
4. `pi/packages/durable/src/harness/tool.ts:207`、`:236-243`（各读前后十余行上下文，约 6 分钟）——重点：:207 在 execute() 之前 commitIntent 把调用意图（含 replay 策略）先落盘；:236-243 恢复时只有"存量策略与当前策略都 safe"才重跑，否则模型拿到 interrupted 错误结果。**要能回答**：durable 为什么在 execute() 之前先提交意图？回执丢失后什么样的工具敢重跑？

**demo 联动点**

- 跑 `04-tool-pipe`：观察 [a]（"42" 被 coerce 修复放行）、[b]（点号路径错误块）、[e][f]（content/details/structuredContent 三通道分发）——对照第 1、2 步。
- 跑 `04-mcp`：观察 [c][d]（协议名与注册名两个命名空间、撞名 hash 后缀）——对照第 3 步；connect 六步顺序在 README 引 `client.ts:205-251`，对照 demo 的三次往复。
- 跑 `04-idempotency`：观察 [a][b][c]（回执丢失先查询/同键同参 dedupe/同键异参拒绝）——对照第 1 步 replay 字段与第 4 步。
- 跑 `04-delegate`：观察 [a][g]（外层 completed ≠ 内层成败、spawn 分配双标识）——对照 :478-511 的结构化结果约定。

**差异素材（供笔记 ④）**：demo 手写 coerce＋每次校验 vs Pi 编译期 `coerce: true`＋WeakMap 按 schema 缓存；demo 工具名只做字符替换 vs Pi 64 字符上限＋sha256 后缀解撞名；demo 自建幂等键表 vs Pi durable"意图先提交＋replay 策略"决定崩溃后敢不敢重跑。

**预计时长**：6+8+6+6 ≈ 26 分钟；加回跑合计约 40 分钟。

---

## 第 5 章：Coding Agent——工具实现、编辑消歧、护栏、恢复

**读前钩子**：读章前先看两个 30 秒版本——05-coding-tools：bash 输出 2616 字符触发截断，为什么丢中段、把 MISSING 与 exit code 留在结尾？05-edit-routes：oldText "timeout = 30" 命中第 4、10 行被拒，为什么文件保持原样？

**Pi 侧主角**：coding-agent 的 `core/tools/` 目录 ＋ agent 包的两层拦截钩子 ＋ ai 包的重试分层。

**阅读顺序**

1. `pi/packages/coding-agent/src/core/tools/` 目录浏览 ＋ `truncate.ts:11-12`、`read.ts:14-18`（合计约 8 分钟）——重点：bash/edit/edit-diff/find/grep/ls/read/write 一个目录装完；truncate 双上限——2000 行/50KB，谁先到谁触发；read 返回带行号前缀，模型才能引用"第 N 行"、edit 才能定位。**要能回答**：截断结果靠哪些字段告诉模型"这只是片段"（对照 TruncationResult 接口）？read 为什么要带行号？
2. `pi/packages/coding-agent/src/core/tools/edit-diff.ts:334-341`（14 行，约 5 分钟）——重点：文档注释写明多编辑策略——全部编辑对同一份原文匹配、再逆序应用保 offset 稳定；fuzzy 匹配在归一化空间跑、行级覆盖回原文。**要能回答**：为什么"对同一份原文匹配"而不是"逐个编辑顺序应用"？05-edit-routes 的"重叠整批拒绝"对应这里哪句话？
3. `pi/packages/agent/src/types.ts:326` ＋ `pi/packages/coding-agent/src/core/extensions/types.ts:1282`、`:1485`（约 20 行，约 6 分钟）——重点：两层拦截——agent 层 beforeToolCall（参数校验后、执行前；block 后循环改发错误工具结果）；扩展层 tool_call 事件（event.input 可原地改写、后续 handler 看得到；结果字段 block/reason/terminate）。**要能回答**：terminate 想提前终止整批，需要满足什么条件？想改参数该用 block 还是改写 event.input？
4. `pi/packages/ai/src/utils/provider-retry.ts:61-77`、`:115-140` ＋ `pi/packages/ai/src/utils/retry.ts:191-195`（约 55 行，约 8 分钟）——重点：provider 层先读 retry-after-ms / retry-after 头、读不到才退到 0.5×2^n 秒（上限 8 秒）带抖动；会话层是纯指数 baseDelayMs×2^(n-1)，上限默认 60 秒。**要能回答**：同一台模型返回 429＋Retry-After 时，provider 层与会话层各等多久？为什么两层都要有上限？

**选读**：`pi/packages/codemode/README.md`（文件级，约 5 分钟）——QuickJS VM 编译成 WASM，脚本唯一能力是调用注入的工具，嵌套工具调用不进 LLM 上下文；`src/runtime/vm.ts` 是其实现（文件级即可）。

**demo 联动点**

- 跑 `05-coding-tools`：观察 [a]（行号前缀）、[b][e]（截断保尾、失败信号在结尾）、[c]（全文落盘只留一行索引）——对照第 1 步。
- 跑 `05-edit-routes`：观察 [a][b]（多处匹配报行号且文件不动）、[c][d]（重叠整批拒绝、两区间按同一初始快照应用）——对照第 2 步。
- 跑 `05-guardrails`：观察 [a][b][c]（不同工具汇入同一条包含检查、结构解析替代黑名单）——对照第 3 步。
- 跑 `05-error-recovery`：观察 [a]（服务端 Retry-After 2000ms 覆盖本地 1000ms）——对照第 4 步。
- 跑 `05-codemode`：观察 [a][b][g]（嵌套 3 次调用在 LLM 侧只是 1 次 run_code；node:vm 不是安全边界）——对照选读。

**差异素材（供笔记 ④）**：demo node:vm（同 isolate 上下文隔离，非安全边界）vs Pi QuickJS+WASM；demo 截断固定保尾 vs Pi 双上限＋TruncationResult 元数据如实标注；demo 静态权限表 vs Pi 双层拦截（agent 层钩子＋扩展层事件可改写参数）。

**预计时长**：8+5+6+8（＋选读 5）≈ 27~32 分钟；加回跑约 45 分钟。本章最厚，可拆两次读。

---

## 第 6 章：交互扩展——双队列、接入、崩溃恢复

**读前钩子**：读章前先看两个 30 秒版本——06-events：同一批 A1/A3 进 steering 队列轮 2 就被看见、改入 followUp 要等 run1 结束才启动 run2，差异到底在哪？06-recovery：确认前崩溃后 SQS 第二次投递同一条消息，为什么该消息的事件数仍是 1？

**Pi 侧主角**：agent 包的 `agent.ts`（Agent 有状态封装）＋ durable 包（其 README 本身就是行为规格）。

**阅读顺序**

1. `pi/packages/agent/src/agent.ts:149-180`、`:197-198`、`:307-315`（约 45 行，约 6 分钟）——重点：两条队列是同一个 PendingMessageQueue 类（peek/drain 支持 all/one 两种模式在 :165-175），差异不在数据结构在语义——Agent 同时持 steeringQueue 与 followUpQueue（:197-198）；:307-315 两个文档注释就是定义：steer="当前 assistant 轮结束后注入"，followUp="agent 本来要停时才启动下一 run"。**要能回答**：数据结构完全相同，行为差异靠什么实现？
2. `pi/packages/agent/src/agent.ts:379-390` ＋ `pi/packages/agent/src/agent-loop.ts:219-226`、`:304`、`:310-317`（约 35 行，约 6 分钟）——重点：prompt() 在 activeRun 存在时抛错，错误文案明说"用 steer() 或 followUp() 排队"；循环内 :219-226 在下次请求前消费排队消息、:304 轮末再取一次 steering、:310-317 停止点取 followUp。**要能回答**：同步 API 怎么把"运行中又来一条消息"从报错变成语义明确的不同处置？
3. `pi/packages/durable/README.md:5`、`:115-127`、`:129-136`、`:265`、`:336`（约 45 行文档，约 10 分钟）——重点：durable 的核心承诺（:5）——先提交后展示，进程死在轮中则重开存储接着跑；resume 与崩溃 pending（:115-127）；同 requestId 重复提交返回已有 submission（:129-136）；崩溃循环受 restartLimit（默认 5）约束（:265）；工具意图在 execute() 前提交、`replay: "safe"` 才重跑（:336）。**要能回答**：requestId 相同的重复提交返回什么？崩溃循环为什么不能靠无限 resume 解决？
4. `pi/packages/durable/src/harness/scheduler.ts:290-316`（文档注释）＋ `:74`、`:570-573`（合计约 8 分钟）——重点：TaskScheduler 的不变式——每个任务转移由一个回调在 Session 线上串行决定；决策区域 #region() 读到未发布写入就等待重跑；:74 的 Checkpoint 类型（phase＋attempt）；:570-573 的 wake/reconcile——"恢复也是工作，进程死在恢复落地前要再唤醒"。**要能回答**：决策区域防的是什么竞争？06-recovery 的"崩溃窗口前落盘决定恢复路径"对应这里哪句？

**demo 联动点**

- 跑 `06-events`：观察 [a][b][d]（同一事件进不同队列命运不同、S1b 产出被 run2 重写）、[g]（去重按键不按 id）——对照第 1、2 步。
- 跑 `06-ingress`：观察 [a]（先写日志后 ack）、[e][f]（同一事件两种去向）——对照第 3 步。
- 跑 `06-recovery`：观察 [a][c]（确认时机决定重复面）、[g]（崩溃窗口前落盘）——对照第 3、4 步。

**差异素材（供笔记 ④）**：demo 双队列靠两套实现 vs Pi 同一队列类换 all/one 模式、差异全在 drain 时机；demo 接入层信封去重 vs durable requestId 幂等提交（同键返回同一 submission）；demo 崩溃恢复剧本 vs durable restartLimit 计数＋意图先提交。

**预计时长**：6+6+10+8 ≈ 30 分钟；加回跑合计约 40 分钟。

---

## 第 7 章：评估——Pi evals 是 vitest harness 思路

**读前钩子**：读章前先看两个 30 秒版本——07-env-reset：runB 跳过复位后零操作得满分、连"测速证据"都跟着泄漏，为什么说假阳性比崩溃更危险？07-paired-stats：成功率 50%→75% 看似大胜，四格表 only-A 那一格装着什么？

> 先立结论：**书里的 judge 与 pass@k/pass^k 是方法论，Pi 里没有对应实现。** Pi 的 evals 包给的是三样东西：vitest 壳（describeEval 把 eval case 当 `it` 跑）、隔离 harness（把 AgentSession 包进一次性环境）、0~1 分容器（report.ts 的 score 校验）。四档 rubric、幻觉否决、Pass@k 统计口径都在你的 demo 里。

**阅读顺序**

1. `pi/packages/evals/evals/smoke.eval.ts:7-17`（11 行，约 4 分钟）——重点：一个 eval case = 一个 `it`：run() 返回 output/errors/usage，直接 expect。**要能回答**：Pi 的 eval 断言的是"输出对不对"还是"过程怎么走"？
2. `pi/packages/evals/src/harness.ts:82-100`、`:225-236`、`:283`、`:419-446`（约 65 行，约 10 分钟）——重点：applyIsolatedEnvironment 覆盖 HOME/USERPROFILE/PI_CODING_AGENT_DIR、删掉所有 PI_EVAL_*，返回还原函数；seedWorkspace 拒绝越出 workspace 的夹具路径；:283 的 mkdtemp 一次性隔离根；finally 里清点 session 快照、dispose 会话、rm 隔离根、还原环境。**要能回答**：eval 为什么要接管 HOME 与 PI_CODING_AGENT_DIR？哪段代码保证"跑崩了也还原"？
3. `pi/packages/evals/src/harness.ts:190-223`（34 行，约 5 分钟）——重点：toTranscriptEvents 把会话归一成三类事件（user 消息/tool_call/tool_result），assistant 的 thinking 与空文本被丢掉。**要能回答**：归一化时哪些内容被丢弃？为什么"逐题归因"需要这种统一事件流？
4. `pi/packages/evals/src/report.ts:93-99`、`:122-134`、`:250-282`、`:284-305`、`:337-358`（约 115 行，约 10 分钟）——重点：score 必须落在 [0,1] 否则 TypeError（:93-99）；session 快照按任务身份 hash 落盘（:122-134）；配对不齐整组 blocked 而不是硬算（:250-282）；配对均值差（:284-305）；flags 里 flaky 按 caseId 判（:337-358）。**要能回答**：两组对比少一次 run 时 Pi 算分吗？flaky 标记加在哪一层、为什么？

**demo 联动点**

- 跑 `07-env-reset`：观察 [b][c]（复位泄漏让开局预检 0/3、"测速证据"跟着泄漏）——对照第 2 步：Pi 用"接管环境＋finally 还原"从机制上堵这类泄漏。
- 跑 `07-paired-stats`：观察 [b][c][f]（净差分/四格只在配对下有效/flaky 在 caseId 层）——对照第 4 步。
- 跑 `07-attrib-prefix`：观察 [a][b]（首错≠验收失败处、三类问题分层记录）——对照第 3 步。
- 跑 `07-eval`：观察 [b][d]（judge 兜失败归因/pass@2 与 pass^2 相反结论）——注意：这两套统计是 demo 实现，Pi 的 report.ts 只有配对均值与 flags。
- 跑 `07-rubric-judge`：观察 [c][d]（否决归零、判据全由程序计算）——Pi 侧只有 score∈[0,1] 的容器（:93-99），四档 rubric 是书的口径。

**差异素材（供笔记 ④）**：demo judge 四档评分＋一票否决 vs Pi 只有 score∈[0,1] 容器（judge 方法论不在 Pi）；demo Pass@k/Pass^k 双指标 vs Pi 配对均值＋flags（no-lift/negative-delta/flaky）；demo 确定性双控环境 vs Pi mkdtemp＋接管 HOME＋finally 还原。

**预计时长**：4+10+5+10 ≈ 30 分钟；加回跑合计约 40 分钟。

---

## 第 8 章：模型后训练——Pi 无对应实现，读轨迹格式

**读前钩子**：读章前先看两个 30 秒版本——08-sft-export：10 条 entry 只走出 8 条消息的样本，e4 与 e6 各因什么被排除？08-loss-mask：同为 JSON，assistant 的调用参数全额计分，环境返回的订单 80 字符为什么计 0？

> Pi 没有任何训练代码。本章"阅读顺序"改为**读什么替代材料**：把 session-manager 的 entry 结构当**轨迹格式素材**——它是"导出 SFT 样本"的原料形态；loss mask 计分规则、偏好对构造都是书的方法论，由 demo 自己实现。

**替代材料**

1. `pi/packages/coding-agent/src/core/session-manager.ts:41`、`:43-50`、`:57-182`（约 145 行，约 10 分钟）——重点：CURRENT_SESSION_VERSION=3；SessionHeader 五字段；SessionEntryBase 只有 type/id/parentId/timestamp 四件事，其上是九类 entry（message / thinking_level_change / model_change / usage / compaction / branch_summary / custom / custom_message / context_edit / label …）。**要能回答**：一棵轨迹树靠哪两个字段连成？哪些 entry 进模型上下文、哪些只落盘（提示：custom 与 custom_message 的文档注释明说了这条分界）？
2. `pi/packages/coding-agent/src/core/session-manager.ts:390-416`、`:439-466`（约 90 行，约 8 分钟）——重点：buildSessionPath 从叶子沿 parentId 回溯到根再反转；sessionEntryToContextMessages 按类型投影——message/custom_message/branch_summary/compaction 产生消息，其余返回空数组；context_edit 在投影层替换内容而不动原 entry。**要能回答**：把 entry 流变成消息序列（也就是 SFT 样本的形状）时，哪几类 entry 产生消息、哪些被丢掉？08-sft-export 的"排除兄弟分支"对应哪一步？
3. `pi/packages/ai/src/types.ts:609-611`、`:664-668`（约 25 行，约 5 分钟）——重点：AssistantMessage.content 是 TextContent|ThinkingContent|ToolCall 的混合数组；ToolResultMessage 是独立角色、带 toolCallId/toolName。**要能回答**：从这两个类型定义出发，loss mask 该遮什么、该保什么？（监督 token 只落在 assistant 侧；toolResult 是环境上下文整条不计分——对照 08-loss-mask 观察 [c][d]。）

**demo 联动点**

- 跑 `08-sft-export`：观察 [a]（叶子取文件最后一条 entry，与 pi buildSessionPath 默认一致）、[b]（两类排除各管一件事）、[d]（孤儿 tool_result 退出码 1）——对照第 1、2 步。
- 跑 `08-loss-mask`：观察 [b][c][d]（调用参数与答复计分/环境返回计 0/mask 决定一半以上字符是否更新参数）——对照第 3 步。
- 跑 `08-preference-pair`：观察 [a]（回溯复刻 pi buildSessionPath）与 `08-task-verify`：观察 [e]（环境反馈不算任务输入）——Pi 只提供"轨迹可重建活跃分支"这个事实，验证与偏好构造是书的方法论。

**差异素材（供笔记 ④）**：Pi entry 树（id/parentId）天然保留兄弟分支 vs demo 只导出活跃分支（被弃分支可审计可回收）；Pi 类型系统里 toolResult 是独立角色 vs demo loss mask 按"环境写的整段计 0"；Pi context_edit 只追加替换投影 vs demo 无投影概念、直接改消息数组。

**预计时长**：10+8+5 ≈ 23 分钟；加回跑合计约 30 分钟。

---

## 第 9 章：持续进化——skills 与 packages 是 Pi 的"经验更新"载体

**读前钩子**：读章前先看两个 30 秒版本——09-skill-evolution：注入后常驻上下文为什么只有三行元数据，模型却能第 1 轮就精准 read_file SKILL.md？09-memory-versioning：只追加组激活率 5/5、遵循率 100%，更新有效率为什么是 0%？

**Pi 侧主角**：skills.ts ＋ package-manager.ts——Pi 的进化机制就是"指令类更新（skills/prompts）＋程序类更新（extensions/packages）"，**没有灰度/验证发布机制**（09-skill-evolution README 已写明这条差距）。

**阅读顺序**

1. `pi/packages/coding-agent/src/core/skills.ts:426-455`（32 行，约 5 分钟）——重点：多来源加载同名 skill 时"先加载者赢"（先到先得＋realPath 去重），输家进 collision diagnostics（带 winnerPath/loserPath）。**要能回答**：两个来源的同名 skill 谁生效？Pi 为什么选"先到先得＋报告"而不是合并或版本化？
2. `pi/packages/coding-agent/src/core/package-manager.ts:262-268`、`:280-288`（约 25 行，约 6 分钟）——重点：resourcePrecedenceRank 给出资源优先序（project 文件 0-1 → user local/settings 2-3 → package 4 → builtin 5）；资源类型只有 extensions/skills/prompts/themes 四种。**要能回答**：project 与 user 的同名资源谁覆盖谁？Pi 的"能力包"总共能装哪几类东西？
3. `pi/packages/coding-agent/src/core/agent-session.ts:3883-3887`、`:3936-3958`（约 45 行，约 8 分钟）——重点：上下文溢出**不重试**（注释明说"由压缩处理，不是重试"）；_prepareRetry 用 settings.maxRetries 预算＋retryDelayMs 退避，超预算时保留计数让上层收尾发最终失败。**要能回答**：为什么上下文溢出不能靠重试解决？重试预算怎么保证"停得下来"？
4. `pi/packages/coding-agent/src/core/package-manager.ts:160-176`（17 行，约 4 分钟）——重点：PackageManager 接口就五个动词：resolve/install/remove/update/list。**要能回答**：Pi 把"经验装入运行时"建模成什么操作？接口里有没有发布/灰度/回滚？（没有——这正是 demo 与 Pi 的差距所在。）

**demo 联动点**

- 跑 `09-skill-evolution`：观察 [c][e]（触发条件式 description 带来源轨迹/注入后一步命中 SKILL.md）——对照第 1、2 步：Pi 的 skill 就是你 demo 的"指令类更新"落点。
- 跑 `09-memory-versioning`：观察 [b][d]（只追加的失败形态由解析规则决定/激活遵循全对但有效率 0%）——对照第 1 步：Pi 靠加载优先序消解冲突，不做版本化替换。
- 跑 `09-knowledge-distillation`：观察 [c][d]（反驳证据改"例外"字段/规则形状变化）——Pi 无对应：五步聚合流程是 demo 实现，Pi 侧只有优先序与碰撞诊断。
- 跑 `09-retry-policy`：观察 [a][c]（同参重复触达的浪费/退避由代码保证行为恒定）——对照第 3 步。
- 跑 `09-trajectory-verifier`：观察 [a]（证据句分型）——Pi 侧对照是 session-manager.ts:1092（会话文件命名）与 :1226（appendMessage 落盘轨迹）的轨迹形态；三层验证器本身 Pi 无对应。

**差异素材（供笔记 ④）**：Pi 先到先得＋碰撞诊断 vs demo 版本化替换可撤销（只追加组的有效率为 0 是反例）；Pi 包管理五个动词（无发布/灰度/回滚）vs demo 五步聚合＋四类转正材料；Pi 溢出交压缩不重试 vs demo 熔断与重试策略对比。

**预计时长**：5+6+8+4 ≈ 23 分钟；加回跑合计约 35 分钟。

---

## 第 10 章：多 Agent 协作——Pi 的回答是"不做"

**读前钩子**：读章前先看两个 30 秒版本——10-multi：两个 worker 同抢一个槽位，"登记成功"为什么恰好 1 次、其余 3 次都是"沿用已登记结果"？10-review-loop：宣称 2/2、独立取证 0/2，审核者凭什么推翻"全部完成"？

**Pi 侧主角**：pi/README.md 本身——本章要读的是 Pi 的立场声明，材料最少，这正是结论。

**阅读顺序**

1. `pi/README.md:15-19`（5 行，约 5 分钟）——重点：Pi 自我定位"minimal, extensible agent harness"，明确写"ships with powerful defaults but skips features like sub-agents and plan mode"，替代路径是"让 Pi 帮你造一个，或装一个按你的方式做的包"。**要能回答**：Pi 为什么不做 sub-agents？这对应书里哪条"多 Agent 收益不抵成本"的判断？什么条件下你才值得自己做（对照 10-multi README 要你回答的两问）？
2. `pi/README.md:90-92`（3 行，约 5 分钟）——重点：Pi 无内置权限系统，默认以启动者权限运行；要更强边界就去容器化（containerization.md 三模式）。**要能回答**：Pi 把安全边界推到哪一层？为什么"边界做在进程外"比"做在 Harness 内"更省维护？
3. **选读**：`pi/packages/durable/src/harness/scheduler.ts:290-316`（同第 6 章第 4 步，约 8 分钟）——Pi 里最接近"多任务协调"的是 durable 的任务所有权树：任务与会话构成一棵树，取消沿树向下。**要能回答**：durable 所有权树对应书 §维度一"上下文是否共享"的哪一档？10-budget-guard 里"取消漏掉独立生命周期分支"在这里有没有对应物？

**demo 联动点**

- 跑 `10-multi`：观察 [a][b][c]（原子登记恰好 1 次成功/3 次"沿用"/静默丢更新）——Pi 侧没有对应实现，10-multi README 要求你回答"为什么不做、什么条件下才值得做"。
- 跑 `10-review-loop`：观察 [a][d][b]（宣称 2/2 独立取证 0/2/审核者拿真实退出码定位）——对照第 1 步：Pi 的立场是"让主 Agent 用工具自己验证"，不开审核者子 Agent。
- 跑 `10-handoff-chain`：观察 [a][d]（两维进展判定/熔断计数粒度决定时机）——去中心化交接 Pi 无对应。
- 跑 `10-optimistic-lock`：观察 [c][d]（拒绝是合并提示）与 `10-budget-guard`：观察 [a][g]（超额排队/取消漏掉独立分支）——对照选读第 3 步：durable 树只覆盖"任务树内"的取消。

**差异素材（供笔记 ④）**：Pi 刻意不做 sub-agents vs demo 原子登记/评审循环自建；Pi 边界在进程外（容器化三模式）vs demo 进程内预算账本与双强度终止；durable 取消沿任务树向下 vs demo 取消传播漏独立生命周期分支。

**预计时长**：5+5（＋选读 8）≈ 10~15 分钟。Pi 侧材料最少——"刻意不做"本身就是本章最该带走的事实。

---

## 三条"读 Pi 的纪律"

1. **只按本手册定点读。** 所有行号都出自 `notes/mapping.md` 与 demo README（已两轮核对）。不要打开编辑器从头通读 agent-loop.ts 或 session-manager.ts——通读会在多层抽象里迷路，而你要的只是"这一段为什么这样写"。读完一段就回 demo 跑对应观察点，别攒着。
2. **不从 interactive-mode.ts / chord 入手。** interactive-mode.ts 是 7000 余行的交互壳层（09-retry-policy 只引它的 :6709-6724 一小段，其余与你无关）；chord 是 durable 底座的进程间对象运行时，与本书无关。入口只有两个：`packages/coding-agent/docs/how-pi-works.md`（49 行）与本手册的行段。
3. **把 test/ 当行为规格读。** `packages/coding-agent/test/suite/`（其 README 明文规定：用 `packages/ai/src/providers/faux.ts` 的 faux provider，不用真实 API key、不联网、CI 安全）与 `packages/agent/test/` 是"无 API key 也能跑"的行为规格——源码行段读不懂时，去 test/ 找同名主题的测试看期望行为，比猜快得多。根目录 `./test.sh` 会自动跳过依赖真实 LLM 的测试。

---

> 出处自查：本手册全部 `文件:行号` 引用均可在 `notes/mapping.md` 或对应 demo README 的「学习到了什么 → Pi 对照」段逐条检索到（`how-pi-works.md:19-21` 为 mapping 收录的 `:17-21` 的子段，用于第 3 章，系构建规格指定读法）；无行号的文件级引用（validation.ts、coerce.ts、naming.ts、codemode/README.md、vm.ts、resource-loader.ts 全文浏览、faux.ts、Pi 根 package.json）均已打开 Pi 对应文件核实后才写入。
