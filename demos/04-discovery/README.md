# 04-discovery — 工具发现对比实验

## 目标是什么

验证书中"工具太多怎么办：层次化组织与主动工具发现"的按需加载机制：同一任务"把订单 #123 标记为已发货"在全量声明 24 个工具定义（模式 A）与"系统提示词只放目录、select_tool 按需加载单个定义"（模式 B）两种模式下，统计各自请求的 `usage.prompt_tokens` 总量与轮数。出处：`ai-agent-book/book/chapter4.md` L171（先提供索引按需加载，Cursor A/B 省 46.9%）、L188（先用检索缩小范围）、L207-211（新工具定义追加到历史而非改系统提示词前缀，保 KV Cache 可复用）、L239（渐进式披露三步：简介→完整定义→执行细节）。

## 先做什么

- Node ≥ 23.6（原生以类型剥离方式运行 TS；自查环境为 v26.4.0）。无需 `npm install`，仅用 Node 内置模块与全局 `fetch`。
- 本地 OpenAI 兼容 LLM 服务：`BASE_URL=http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`，需支持 `tool_calls` 且非流式响应带 `usage.prompt_tokens`。由 agent-lab 环境提供，启动方式见实验场总说明。
- 服务不可达或响应缺 `usage.prompt_tokens` 时 demo 直接报错、退出码 1（规格约定无 LLM 回退，不猜数）。
- 注意：本地服务有路由限流（HTTP 429 `routing_cooldown`），配额耗尽后进入约 15 分钟一个周期的惩罚冷却（实测 2026-11-28 16:17→16:32→16:47→17:02→17:17 逐周期递延：即使等过声明的恢复点，请求也可能开启下一周期）。demo 解析服务端声明的 `reset_at`、等过恢复点后自动重发同一请求（传输层重试，非结果回退），但**整个运行（含等待）被约束在约 225s 内**（运行器对进程有 240s 硬超时）：恢复点落在窗口内则等待重试；超出窗口则几秒内如实退出 1 并打印服务端恢复时间，请在该时间后重跑。请不要在 demo 之外高频探测服务，否则冷却窗口会被持续递延。

## 后做什么

```bash
cd agent-lab/demos/04-discovery
node main.ts          # 无参数，全自动跑完两种模式，服务正常时约 50 秒
rm -rf sandbox/       # 可选：清理上一次运行的产物后重跑（产物由成功运行自动再生）
```

服务处于限流冷却时：恢复点在窗口内会自动等待重试（控制台出现 `[限流] HTTP 429 ... 等待 Ns 后重试` 行），单次运行最长约 225s；恢复点超出窗口则快速失败并打印 `[错误] 429 冷却至 HH:MM:SS ... 请在该时间后重跑`。

## 会得到什么结果

以下为 2026-11-28 两次真实运行的输出要点（两次结果一致）：

- `[1]` 打印 24 个电商域假工具的体量对比：完整定义序列化 **8163 字节** vs 目录 **794 字节**（约 10.3 倍）。`mark_order_shipped` 是唯一任务相关工具，其余 23 个为干扰项（含 `mark_order_cancelled`、`mark_refund_shipped`、`query_shipment_status`、`create_shipment_label` 等相近名称制造选择难度）。
- 模式 A 共 **2 轮、prompt_tokens 合计 5390**：轮 1（2661）模型从 24 个完整定义中直接选出并调用 `mark_order_shipped({"order_id":"123"})`，main.ts 打印调用参数后模拟执行（写入 `sandbox/orders.jsonl`，打印"订单 #123 → shipped"语义的结果）；轮 2（2729）模型回结束语。
- 模式 B 共 **3 轮、prompt_tokens 合计 3178**：轮 1（754）模型输出 `select_tool({"name":"mark_order_shipped"})`；main.ts 按名加载该工具的完整 JSON Schema，以追加消息（tool 角色消息，含完整定义文本）进入历史并把定义追加到请求 `tools` 尾部，**系统提示词三轮逐字节不变**（打印 `系统提示词逐字节不变=true`）；轮 2（1178）模型真正调用 `mark_order_shipped({"order_id":"123"})`；轮 3（1246）结束语。
- `[4]` 对照表：`节省百分比 (A-B)/A = 41.0%（B 比 A 少 2212 prompt_tokens，多 1 轮请求）`；两模式任务完成均打 ✓，判定标准为 mark_order_shipped 被实际调用且参数 `order_id` 含 "123"。
- `[5]` 产物写入 demo 目录 `sandbox/`：`orders.jsonl`（每次发货一行 JSON 记录）与 `run-log.json`（两种模式的轮数、tokens、完成标志、追加定义清单、限流等待统计）；结尾打印 `demo 完成`。若运行中触发过限流，`[4]` 后会附一行限流等待汇总；等待期间不计入任何 token 统计。

## 观察什么

- **prompt_tokens 总量差与节省百分比**：本 demo 稳定在约 41%，对照书中 Cursor A/B 的 46.9%（chapter4.md L171）——节省幅度随工具数量与目录长度变化，24 个工具规模下两者同量级；把工具加到上百个再跑，比值会继续拉开。
- **轮数差与延迟代价**：B 比 A 多一轮请求（select_tool 环节）。对应 L188 的权衡句：检索/选择返回的工具太少会漏掉下一步接口，太多则既占上下文又难选——本 demo 用全量目录回避了检索质量问题，代价是**目录 24 行在 B 的每一轮都重复计入 prompt_tokens**（轮 2、轮 3 各比轮 1 多付 794 字节目录对应的 token）。
- **前缀稳定（KV Cache）**：盯 `系统提示词逐字节不变=true` 与追加消息里的完整定义——对应 L207 的权衡句：若每次发现新工具都改请求开头的工具清单，序列化前缀就变，缓存只能复用到首个变化位置；B 的做法是定义追加到历史、`tools` 数组也只往后追加不重排。进一步可看响应 `usage.prompt_tokens_details.cached_tokens`（本地服务本次运行缓存命中为 0，真实部署中稳定前缀 + 追加式历史应产生命中）。
- **相近名称下的选择正确率**：模式 A 中模型要在 `mark_order_shipped` 与 `mark_order_cancelled/delivered/returned`、`mark_refund_shipped`、`query_shipment_status` 之间挑选，对应 L165"名称和用途相近的工具越多，模型就越容易选错"与 L229 对"选错"的界定（目标工具在候选里却选了别的才算）。
- **行为噪声是混杂变量**：第一版运行中模式 A 曾先连调 3 个查询工具再宣布"无法完成"——最终版给两种模式写入了逐字一致的"直接执行"指令（main.ts 的 `ACT` 常量），否则探索行为会混入对比。这正是 L229 讨论的实验设计问题：两组若连指令、消息位置都不同，就说不清差异来自哪个变量。
- **completion_tokens 也在变**：节省不只发生在输入侧（两次运行 A/B 输出 token 分别为 161/112 与 171/175），B 因上下文短、输出也略省，但该项波动大，不作主指标。

## 学习到了什么

- **机制**：渐进式披露三步（L239）在本 demo 的映射——①启动时只给 `name — 一句话描述` 目录（系统提示词 794 字节）；②选中后完整 JSON Schema 定义以追加消息进入历史；③执行细节以 tool 结果消息回传。模式 A 则是 L171"全量定义会占用上下文"的对照组。
- **权衡**：按需加载省输入 token（-41%）但多一轮请求与延迟；目录本身也要占 token 且每轮重复；工具越少越准与覆盖面之间是 L188 的取舍。边界：24 个工具、单任务、单轮精确按名选择——工具库扩大后目录会膨胀到难以浏览（L241），需要关键词/语义检索（L188）与执行中多轮按需发现（L192-196 的 MCP-Zero、Tool Search Tool 思路），那是本 demo 未覆盖的部分。
- **Pi 对照**（工业实现与 demo 的差异）：
  - `pi/packages/coding-agent/src/core/mcp-servers.ts:61` 定义 `McpExposure = "codemode" | "deferred" | "direct" | "hidden"`——模式 A 对应 `direct`（工具像普通工具一样声明给模型），模式 B 对应 `deferred`（`tool_search` 加载后才声明给模型）。
  - `pi/packages/coding-agent/src/extensions/mcp/index.ts:9-14` 文档写明两种曝光的行为差异，且连接在后台运行、按需等待（L6-8：连接在后台即启动，首个用户提示只等待有 `direct` 工具的服务器，`direct` 之外的服务器到 codemode 脚本/`tool_search`/资源工具真正用到时才等待其就绪——是"等待"按需而非"启动"按需，启动见 index.ts:586-591 `startConnection` 注释「Connect the server in the background」）——demo 无进程概念，只有内存中的定义表。
  - `pi/packages/coding-agent/src/extensions/tool-search/tool.ts:306-320` 的 `searchAndLoad`：对未激活且可搜索（`deferred`/`codemode`，见 L292-294）的工具做 BM25 检索，命中即 `setActiveTools`，下一次模型调用时声明。demo 的 `select_tool` 是它的退化版：不做 BM25，由模型按目录名精确选择；pi 的 `tool_search` 描述刻意不列工具清单以保持自身前缀稳定（tool.ts:317-320 注释），demo 对应物是系统提示词里那份不变的目录。
  - 定义注入方式：工业实现由 provider 原语承担（OpenAI `tool_search`/`tool_search_output`、Anthropic `tool_reference`，chapter4.md L211），定义由服务端插入；demo 用追加 tool 消息 + `tools` 数组尾部追加来模拟，机制同构（L207-211：新定义随发现结果追加到历史、保留已有定义位置）。
