# 04-discovery —— 工具发现对比：全量声明 vs 目录 + 按需加载

## 30 秒版本

**定理**：目录常驻、定义按需追加：省四成输入 token，代价多一轮请求。

```mermaid
flowchart TB
    T["任务：标记订单 #123"] --> A["模式 A：24 个完整定义全量声明"]
    T --> B["模式 B：系统提示词只放目录"]
    A --> C["轮 1 直接选出工具并调用"]
    C --> D["轮 2 结束语：2 轮请求"]
    B --> E["轮 1 select_tool 按名加载"]
    E --> F["完整定义追加进历史（系统提示词不变）"]
    F --> G["轮 2 真正调用 → 轮 3 结束语"]
```

**开始前你需要知道的 3 件事**

- 先提供索引、用到时再加载定义：Cursor A/B 省 46.9% token（chapter4.md L171）。
- 新工具定义追加到历史而非改请求开头，保 KV Cache 前缀可复用（chapter4.md L207-211）。
- 渐进式披露三步：简介 → 完整定义 → 执行细节（chapter4.md L239）。

## 先做什么

- **Node ≥ 23.6**（自查环境 v26.4.0）；零依赖，仅 Node 内置模块与全局 `fetch`。
- **本地 OpenAI 兼容 LLM**：`http://127.0.0.1:3065/v1`，模型须支持 tool_calls 且非流式响应带 `usage.prompt_tokens`。服务不可达或缺 usage 字段时直接报错、退出码 1（规格约定无 LLM 回退，不猜数）。
- **限流注意**：本地服务 429 冷却约 15 分钟一周期、可逐周期递延。demo 解析服务端 `reset_at`、过恢复点自动重发同一请求，单次运行含等待约束在约 225s 内（运行器 240s 硬超时）；超出窗口则快速退出 1 并打印恢复时间，届时重跑。请勿在 demo 之外高频探测服务。

## 后做什么

```bash
cd agent-lab/demos/04-discovery && node main.ts    # 全自动两种模式，服务正常约 50 秒
rm -rf sandbox/    # 可选：清理上次产物后重跑（成功运行自动再生）
```

- 触发限流时控制台出现 `[限流] HTTP 429 … 等待 Ns 后重试`；等待不计入任何 token 统计。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出；2026-11-28 两次真实运行一致）
[1] 24 个电商域假工具：完整定义 8163 字节 vs 目录 794 字节（约 10.3 倍）     ← [a]
    mark_order_shipped 是唯一任务相关工具，其余 23 个为相近名称干扰项         ← [b]
模式 A（全量声明）：2 轮，prompt_tokens 合计 5390                          ← [c]
    轮 1（2661）直接调用 mark_order_shipped({"order_id":"123"}) → 模拟执行
    轮 2（2729）结束语
模式 B（目录+按需加载）：3 轮，prompt_tokens 合计 3178                     ← [d]
    轮 1（754）select_tool({"name":"mark_order_shipped"}) → 定义以追加消息进历史
    系统提示词逐字节不变=true                                             ← [e]
    轮 2（1178）真正调用 mark_order_shipped；轮 3（1246）结束语
[4] 节省百分比 (A-B)/A = 41.0%（B 少 2212 prompt_tokens，多 1 轮请求）       ← [f]
    两模式任务完成均打 ✓（判定：mark_order_shipped 被调用且 order_id 含 "123"）
[5] 产物写入 sandbox/：orders.jsonl + run-log.json（轮数/tokens/完成标志/追加定义清单）；demo 完成
```

节省百分比与逐轮 token 逐次运行略有波动（两次核对运行数字一致，稳定在约 41% 量级）；两模式的轮数结构固定。

## 观察什么

- 看输出 [c][d][f]：B 省 41% 输入 token 但多一轮请求——对照 Cursor 的 46.9%（chapter4.md L171），幅度随工具数与目录长度变化；工具加到上百个再跑，比值会继续拉开。
- 看输出 [e]：系统提示词三轮逐字节不变、定义追加进历史——若每次发现新工具都改请求开头清单，前缀变、缓存只复用到首个变化位置（chapter4.md L207-211）。可看 `usage.prompt_tokens_details.cached_tokens`（本地服务本次命中为 0，真实部署中稳定前缀应产生命中）。
- 看输出 [a][b]：目录 794 字节在 B 的每一轮都重复计入——按需加载不免费；相近名称（mark_order_cancelled、mark_refund_shipped 等）制造选择难度（chapter4.md L165）。选错的界定：目标工具已在候选里却选了别的才算（L229）——本 demo 两模式均选对。
- 看输出 [c][d]：两模式写入逐字一致的「直接执行」指令以控制行为噪声（main.ts 的 ACT 常量）——第一版模式 A 曾连调 3 个查询工具后宣布无法完成；两组若连指令都不同，就说不清差异来自哪个变量（chapter4.md L229）。
- 看输出 [f]：completion_tokens 也随运行波动（两次运行 A/B 为 161/112 与 171/175），B 因上下文短输出略省——该项波动大，不作主指标。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 曝光模式 | 模式 A≈direct、模式 B≈deferred（内存定义表） | McpExposure 四模式 codemode/deferred/direct/hidden（mcp-servers.ts:61，行为见 index.ts:9-14） | Pi 多两档：codemode 只进脚本、hidden 不可达 |
| 启动与等待 | 无进程概念，定义即查即得 | 连接后台立即启动，首个提示只等 direct 工具（index.ts:6-8、:586-591） | 延迟的是等待而非启动 |
| 发现方式 | select_tool 按目录名精确选择 | tool_search 对可搜索工具做 BM25 后 setActiveTools（tool.ts:306-320、:292-294） | 目录浏览不了的大库需要检索兜底（chapter4.md L188） |
| 描述稳定 | 目录文本三轮不变 | tool_search 描述刻意不列工具清单（tool.ts:317-320） | 同为保自身前缀稳定 |
| 定义注入 | 追加 tool 消息 + tools 数组尾部追加 | provider 原语：OpenAI tool_search / Anthropic tool_reference（chapter4.md L211） | demo 用消息模拟，机制同构（L207-211） |

边界：24 个工具、单任务、单轮精确按名选择；工具库扩大后目录会膨胀到难以浏览（chapter4.md L241），需要关键词/语义检索（L188）与执行中多轮按需发现（L192-196 的 MCP-Zero、Tool Search Tool 思路）——demo 未覆盖。

出处：书 `chapter4.md` L165、L171、L188、L192-196、L207-211、L229、L239、L241；Pi `pi/packages/coding-agent/src/core/mcp-servers.ts:61`、`pi/packages/coding-agent/src/extensions/mcp/index.ts:6-8、:9-14、:586-591`、`pi/packages/coding-agent/src/extensions/tool-search/tool.ts:292-294、:306-320、:317-320`。
