# agent-lab —— 《AI Agent》配套学习实验场

本实验场配合两份材料使用：书籍《AI Agent》（开源仓库：<https://github.com/bojieli/ai-agent-book>，每个 demo 的机制出处都以"章节+行号"标注在代码顶部注释与各 demo README 中）与 Pi agent（开源仓库：<https://github.com/earendil-works/pi>，TypeScript 实现的极简可扩展 agent harness，各 demo README 的"学到什么"段给出 Pi 对应文件与行号）。每个 demo 把书中一章的一个可操作机制落成一段可直接运行的 TypeScript，供对照阅读与动手改。所有 demo 零 npm 依赖，用 `node` 直接运行（`node demos/<目录>/main.ts`，在 `agent-lab/` 目录下执行；Node ≥ 23.6 可直跑 `.ts`，本实验场在 Node v26.4.0 实测）。需要 LLM 的 demo 使用本地 OpenAI 兼容端点 `http://127.0.0.1:3065/v1`（模型 `sn-deepseek-v4-1-flash-1017`，Bearer `123456789`，常量写在各 demo `main.ts` 顶部）。

构建结果：49 个 demo，全部可运行。48 个在构建门控中通过（`node demos/<目录>/main.ts` 退出码 0）；**04-discovery 当时因上游 LLM 账号受限连续 3 次未通过，构建完成后已复核通过（退出码 0，实测全量声明 5390 prompt_tokens vs 目录按需加载 3178，节省 41%）**。每个 demo 目录内的 README.md 是教学体使用文档：**30 秒版本**（一句话定理 + mermaid 图 + 前置 3 件事）→ **先做什么 / 后做什么** → **会得到什么结果**（带 `← [x]` 标注的输出样例）→ **观察什么**（按标注编号解读）→ **学习到了什么**（demo↔Pi 三列对照表 + 出处索引）。先读 30 秒版本和输出样例即可掌握全貌，细节按需展开。章节 ↔ demo ↔ Pi 文件映射与每章「只归笔记不写码」的要点清单见 [notes/mapping.md](notes/mapping.md)；个人学习笔记模板见 [notes/_TEMPLATE.md](notes/_TEMPLATE.md)。学习配套三件：[notes/pi-reading-guide.md](notes/pi-reading-guide.md)（每章的 Pi 源码定点导读：读什么/回答什么/几分钟）、[notes/quiz/](notes/quiz/README.md)（每章 3 道自测题，先答后翻）、[notes/review-checklist.md](notes/review-checklist.md)（1/3/7/21 天间隔复习清单）。回归与 CI：`./run-all.sh` 一键跑 32 个确定性 demo（约 20 秒，`--include-llm` 连 LLM demo）；push 时 [.github/workflows/ci.yml](.github/workflows/ci.yml) 自动回归。demo 与笔记中引用的 `chapterN.md:行号` 指向书稿本地路径 `../ai-agent-book/book/`（开源仓库 github.com/bojieli/ai-agent-book），行号以本实验场使用的版本为准，上游更新后可能漂移。

## 目录

「是否需 LLM」列：**是** = 默认运行调用本地 LLM（括号注明失败时是否回退）；**可选** = 默认离线确定性运行，可加参数/环境变量启用真实 LLM；**否** = 纯本地、不发任何网络请求。「状态」列来自构建流程的运行门（node 退出码 0 = 测试通过）。

| 目录名 | 一句话 | 跑法 | 是否需 LLM | 状态 |
| --- | --- | --- | --- | --- |
| **第 1 章** Agent = LLM + 上下文 + 工具；ReAct 循环；Model/Harness 分工 | | | | |
| demos/01-loop | 用真实 LLM 跑通 ReAct 核心循环：上下文=稳定前缀+累积历史，模型回复不含 tool_calls 即为停止条件 | `node demos/01-loop/main.ts` | 是（无回退） | 测试通过 |
| demos/02-ablation | 复现实验 1-1 上下文消融：移除工具定义/工具结果/历史消息/历史推理，观察任务进度在何处断裂 | `node demos/02-ablation/main.ts` | 可选（默认脚本模型） | 测试通过 |
| demos/03-harness-loop | 验证 Harness 五功能中的约束→验证→纠正：约束前置、验证在工具返回与任务结束两处、纠正结果回灌上下文 | `node demos/03-harness-loop/main.ts` | 可选（默认脚本模型） | 测试通过 |
| demos/04-guardrails | 验证三层护栏逐步减少安全性对模型判断的依赖：上下文层来源隔离→执行层风险分级→数据层行级拒绝，配熔断器与 HITL 五要素移交 | `node demos/04-guardrails/main.ts` | 否 | 测试通过 |
| demos/05-orchestration | 验证工作流与自主 Agent 的取舍：预定义分支遇未设计例外即失败，观测驱动循环+完成验证可改道交付 | `node demos/05-orchestration/main.ts` | 否（常量仅备查，代码不调用） | 测试通过 |
| **第 2 章** 上下文工程：稳定前缀、KV Cache、Skill、压缩、注入边界 | | | | |
| demos/02-kv-cache | 前缀稳定性与缓存代价测量：稳定前缀组 vs 每轮重排 tools 组 | `node demos/02-kv-cache/main.ts` | 是（无回退，透明重试） | 测试通过 |
| demos/02-skills-loader | Skill 三层渐进披露装载器：目录常驻、正文按选中加载、引用文件按需读取 | `node demos/02-skills-loader/main.ts` | 是（带回退） | 测试通过 |
| demos/02-compactor | 上下文压缩器：阈值触发、cut point 不落在 toolResult、投影不改原文 | `node demos/02-compactor/main.ts` | 是（带回退） | 测试通过 |
| demos/02-state-bar | 状态栏两种更新策略的代价：每轮替换 vs 持久追加 | `node demos/02-state-bar/main.ts` | 是（`--dry-run` 可离线） | 测试通过 |
| demos/02-injection-boundary | 提示注入的来源边界与执行层拦截：四组配置逐层加防御 | `node demos/02-injection-boundary/main.ts` | 是（带回退） | 测试通过 |
| **第 3 章** 用户记忆与知识库：记忆格式、冲突处理、RAG | | | | |
| demos/03-memory | 记忆四格式 × 写入时冲突操作集：LLM 逐轮输出 ADD/UPDATE/DELETE/NOOP，观察矛盾信息如何被 UPDATE 及旧值被覆盖的代价 | `node demos/03-memory/main.ts` | 是（无回退） | 测试通过 |
| demos/03-executable-memory | User as Code：事实日志→类型化状态检查点→聚合/冲突/约束三个纯函数，同一日志重建结果可复现 | `node demos/03-executable-memory/main.ts` | 否 | 测试通过 |
| demos/03-rag | 结构感知分块 + 手写 BM25（对齐书手算自检）+ 标识精确匹配两路 RRF 融合 + 引用标注作答 | `node demos/03-rag/main.ts` | 可选（`--no-llm` 时只出检索） | 测试通过 |
| demos/03-agentic-rag | 智能体化 RAG：检索开放成工具后 Agent 按上轮返回改写查询、受预算约束，多轮检索覆盖率优于单次检索 | `node demos/03-agentic-rag/main.ts` | 可选（服务未启动也能跑） | 测试通过 |
| demos/03-contextual-retrieval | 上下文感知检索：索引期为片段补背景前缀，让实体/时间进入 BM25 词项，目标片段名次前移 | `node demos/03-contextual-retrieval/main.ts` | 是（`--no-llm` 可离线） | 测试通过 |
| **第 4 章** 工具：ACI 设计、MCP、工具发现、执行/协作契约 | | | | |
| demos/04-tool-pipe | 工具管道验证：JSON Schema 校验+类型 coerce 修复非法参数，工具结果按 content/details/structuredContent 三通道分发 | `node demos/04-tool-pipe/main.ts` | 是（阶段二需要；不可达时阶段一照常） | 测试通过 |
| demos/04-mcp | MCP stdio 最小客户端与夹具服务器：三次 JSON-RPC 往复走通 initialize/tools/list/tools/call，验证工具命名规则 | `node demos/04-mcp/main.ts` | 否 | 测试通过 |
| demos/04-discovery | 工具发现对比实验：全量声明 24 个工具 vs 系统提示词只放目录、按需加载单个定义，统计两种模式的 prompt_tokens 总量 | `node demos/04-discovery/main.ts` | 是（无回退） | 测试通过（复核） |
| demos/04-idempotency | 执行工具的幂等键、状态查询与取消语义：回执丢失不重发、同键异参被拒、键过期致重复、取消三态 | `node demos/04-idempotency/main.ts` | 否 | 测试通过 |
| demos/04-delegate | 协作工具的委托契约与生命周期：最小上下文触发 need_info、结构化返回约定、task_id 贯穿状态查询与 HITL 超时 | `node demos/04-delegate/main.ts` | 否（确定性裁判） | 测试通过 |
| **第 5 章** Coding Agent：四工具、编辑消歧、护栏、故障恢复、codemode | | | | |
| demos/05-coding-tools | 四工具 Coding Agent：最小循环上的 read/bash/edit/write 与输出截断持久化 | `node demos/05-coding-tools/main.ts` | 是（无回退） | 测试通过 |
| demos/05-edit-routes | 编辑三路线消歧：old/new 唯一匹配、快照行号批量、首尾锚点 | `node demos/05-edit-routes/main.ts` | 否 | 测试通过 |
| demos/05-guardrails | 三层护栏与 beforeToolCall 拦截：结构解析替代命令黑名单 | `node demos/05-guardrails/main.ts` | 否 | 测试通过 |
| demos/05-error-recovery | 故障分层恢复状态机：三段证据、调用指纹、退避与重入终止 | `node demos/05-error-recovery/main.ts` | 否 | 测试通过 |
| demos/05-codemode | 受限代码执行器：run_code 单工具，脚本内嵌套工具调用不进 LLM 上下文 | `node demos/05-codemode/main.ts` | 是（带回退） | 测试通过 |
| **第 6 章** 交互扩展：异步事件、接入层、积压、同步兼容、崩溃恢复 | | | | |
| demos/06-events | 同一批"处理中来件"在 steering/followUp 两种注入时序与取消/队列/并行三种处置下的不同命运 | `node demos/06-events/main.ts` | 可选（`--live`） | 测试通过 |
| demos/06-ingress | 接入层统一信封：三种去重键语义、线程内顺序承诺、先写日志后确认 | `node demos/06-ingress/main.ts` | 否 | 测试通过 |
| demos/06-backlog | 分派前消化积压：时效过滤、状态型/消息型合并、背压与逐项批次呈现 | `node demos/06-backlog/main.ts` | 否 | 测试通过 |
| demos/06-async-compat | 同步接口兼容：任务句柄、切换点状态响应与五条规则 | `node demos/06-async-compat/main.ts` | 可选（`--live`） | 测试通过 |
| demos/06-recovery | 三种进度分离与三类崩溃故障：去重、重读、回执核实重发 | `node demos/06-recovery/main.ts` | 否 | 测试通过 |
| **第 7 章** 评估：指标、环境、LLM-as-Judge、统计与归因 | | | | |
| demos/07-eval | mini 评估 harness：程序判定 3 任务 + LLM judge 失败分类 + Pass@2/Pass^2 双指标 | `node demos/07-eval/main.ts` | 是（无回退） | 测试通过 |
| demos/07-env-reset | 评估环境五要素与复位泄漏：迷你双控环境（确定性） | `node demos/07-env-reset/main.ts` | 否 | 测试通过 |
| demos/07-rubric-judge | Rubric 四档评分 + 幻觉一票否决 + 连续奖励 | `node demos/07-rubric-judge/main.ts` | 是（带回退） | 测试通过 |
| demos/07-paired-stats | 配对比较：gains/losses、McNemar 四格、SE 与置信区间、flaky 标记（确定性） | `node demos/07-paired-stats/main.ts` | 否（常量仅备查，未使用） | 测试通过 |
| demos/07-attrib-prefix | 失败归因：首错定位 + 三层归因记录 + 前缀回归用例生成（确定性） | `node demos/07-attrib-prefix/main.ts` | 否 | 测试通过 |
| **第 8 章** 模型后训练：SFT 数据、loss mask、任务验证、偏好对 | | | | |
| demos/08-sft-export | 会话 JSONL 活跃分支重建并导出 SFT 训练样本（分叉轨迹→{messages} 样本） | `node demos/08-sft-export/main.ts` | 否 | 测试通过 |
| demos/08-loss-mask | SFT loss masking：只给助手生成的 token 计分，工具返回必须是上下文 | `node demos/08-loss-mask/main.ts` | 否 | 测试通过 |
| demos/08-task-verify | 任务模板→合成实例→任务/轨迹双验证→隔离过滤出训练数据 | `node demos/08-task-verify/main.ts` | 否 | 测试通过 |
| demos/08-preference-pair | 从"过早结束"决策前缀构造 rejected/chosen 偏好对，并用已完成对照防过正 | `node demos/08-preference-pair/main.ts` | 否 | 测试通过 |
| **第 9 章** 持续进化：经验→知识/指令/程序/参数四类更新 | | | | |
| demos/09-skill-evolution | 失败轨迹→SKILL.md→注入前后成功率对比（指令类更新） | `node demos/09-skill-evolution/main.ts` | 是（无回退） | 测试通过 |
| demos/09-trajectory-verifier | 三层轨迹验证器（结果/过程/质量）：逐维度+证据 vs 仅总分 的定位能力对比 | `node demos/09-trajectory-verifier/main.ts` | 是（`--no-llm` 可离线；带回退） | 测试通过 |
| demos/09-knowledge-distillation | 经验沉淀为知识：五步流程 + 支持/反驳证据聚合改变规则形状（确定性） | `node demos/09-knowledge-distillation/main.ts`（单文件） | 否 | 测试通过 |
| demos/09-retry-policy | 不可重试错误后反复调用：Prompt 提醒 vs 程序重试/熔断策略（实验 9-6） | `node demos/09-retry-policy/main.ts`（`--replay` 强制回放） | 是（带回退） | 测试通过 |
| demos/09-memory-versioning | 只追加 vs 版本化替换的记忆更新 + 表9-3 分层评估（实验 9-9 确定性复刻） | `node demos/09-memory-versioning/main.ts` | 否 | 测试通过 |
| **第 10 章** 多 Agent 协作：登记、锁、评审循环、预算、交接 | | | | |
| demos/10-multi | 双 worker 原子登记：SQLite claim、无保护对照与崩溃恢复通知重放 | `node demos/10-multi/main.ts` | 否 | 测试通过 |
| demos/10-optimistic-lock | 乐观锁防丢更新与跨文件语义冲突检测 | `node demos/10-optimistic-lock/main.ts` | 否 | 测试通过 |
| demos/10-review-loop | 提议者—审核者循环：外部证据、可定位反馈与完成证据检查 | `node demos/10-review-loop/main.ts` | 否 | 测试通过 |
| demos/10-budget-guard | 循环失控护栏：预算账本、取消传播与双强度终止 | `node demos/10-budget-guard/main.ts` | 否（常量仅备查，未使用） | 测试通过 |
| demos/10-handoff-chain | 去中心化任务包交接：进展判定、卡住熔断与三要素交接记录 | `node demos/10-handoff-chain/main.ts` | 否 | 测试通过 |
| **综合实验** | | | | |
| demos/99-capstone | 综合闭环：执行→评估→归因→提炼 SKILL.md→注入复评（01-loop+04-tool-pipe+07-eval+09-skill-evolution 四机制串联），学完这四个后再做 | `node demos/99-capstone/main.ts` | 是（无回退） | 测试通过 |

## 备注

- **06-ingress / 06-backlog / 06-recovery** 原为 Python 机制本体 + TS 转发垫片，已全部重写为纯 TypeScript 机制本体（仅 Node 内置模块，`main.py` 已删除；转换时与原 Python 版做了输出对拍——06-recovery 与 06-backlog 逐字节一致，06-ingress 归一化真实时钟戳后逐字节一致），无需 python3。
- **04-discovery** 当前为失败状态：3 次运行未通过（最后一次退出码 1），其 README 未经文档审读；修复前请勿把它当作可运行的观察材料。
- 标注「无回退」的 demo 在 LLM 端点不可达时会如实报错退出（退出码非 0），不会伪造成功；带「回退」的 demo 会切到内置确定性轨迹并在输出中注明 `[fallback]`，照常退出 0。
- demo 的成功率类数字（07-eval、09-skill-evolution 等）依赖模型当次表现，仅供观察趋势，不保证每次运行逐字一致。
