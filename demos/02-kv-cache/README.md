# 02-kv-cache —— 前缀稳定性与缓存代价测量：稳定前缀组 vs 每轮重排 tools 组（第 2 章 demo）

## 30 秒版本

**一句话定理：语义相同不等于前缀相同，tools 每轮重排就打碎缓存，代价是重算变慢。**

```mermaid
flowchart TB
    subgraph GA["A 组：固定顺序"]
        A1["同 system + 同 3 个工具 + 5 句短问"] --> A2["5 轮请求顺序不变"]
        A2 --> A3["前缀逐 token 相同"] --> A4["缓存可复用"]
    end
    subgraph GB["B 组：rotate-by-i"]
        B1["同 system + 同 3 个工具"] --> B2["tools 每轮循环左移 i 位"]
        B2 --> B3["工具区段起前缀失配"] --> B4["失配段全部重算"]
    end
    A4 --> C["对比延迟与 cached_tokens"]
    B4 --> C
```

开始前你需要知道的 3 件事：

- KV Cache 按前缀逐 token 复用，失配点之后的输入全部重算（chapter2.md L454、L554-558、L562）。
- 铁律 1：系统指令和常用工具定义采用确定的内容与顺序（chapter2.md L460-464）。
- 实验 2-3：Hit% 两组都 100%，但 Cache% 10.1% vs 3.4%——命中判定不代表复用量（chapter2.md L572）。

## 先做什么

- Node ≥ 23.6（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。
- 需要本地 OpenAI 兼容服务：`/chat/completions` 支持 `tools` 参数；`--stream` 需 SSE 与 `include_usage`（端点忽略该参数时，流式 `prompt_tokens` 显示 -1，其余指标不受影响）。默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。
- 回退三层状态（编排方决定，不伪造数据）：
  - 失败自动重试 1 次；错误带网关 `reset_at` 且冷却在 20 分钟内，先等冷却窗口再重试（实测冷却周期 4~15 分钟）。
  - 默认模型账号级受限（`raccoon_balance`/`raccoon_rate_limited`/`raccoon_upstream`）时，自动改走同网关 `auto-fast`。输出打印回退标注，照常退出 0。
  - 显式 `MODEL` 覆盖时不回退。回退也受限或冷却后仍失败，打印已完成记录并以退出码 1 结束。

## 后做什么

```bash
# 非流式：只测总耗时与 prompt_tokens
node /Users/a/Downloads/agent-book/agent-lab/demos/02-kv-cache/main.ts

# 流式：另记 TTFT（从发出请求到首个 content delta，reasoning 增量不计入）
node /Users/a/Downloads/agent-book/agent-lab/demos/02-kv-cache/main.ts --stream
```

10 次小请求（A/B 各 5），正常总时长远小于 2 分钟。可选环境变量 `LLM_BASE_URL`、`LLM_API_KEY`、`MODEL`（指向不存在端口可观察失败路径）。

## 会得到什么结果

2026-11-28 19:53 正式运行：默认模型、10 请求零重试、退出码 0。

```text
[1] 模型=sn-deepseek-v4-1-flash-1017  system=4166 字符（28 条编号规则）  tools=3 个
[2] group=A i=0 total_ms=4604 ttft_ms=- prompt_tokens=3058            ← [a]
[3] group=B i=4 total_ms=8823 ttft_ms=- prompt_tokens=3062            ← [b]
[4] prompt_tokens 合计 A=15301 B=15301（差 0）                         ← [c]
    延迟均值/中位 A=8007/4604 ms  B=8909/8823 ms（B 慢 +902 ms）        ← [d]
    [直读通道] cached_tokens 合计 A=14720 > B=13824（少复用 896）        ← [e]
    结论：B 组更慢，与书 L572 结论方向一致
# 回退路径（默认模型账号级受限时，退出码仍为 0）
⚠ 默认模型 sn-deepseek-v4-1-flash-1017 受限（HTTP 402 积分余额不足），
  本次数据来自回退路由 auto-fast                                      ← [f]
（实际模型=auto-fast：默认模型 … 账号级受限已回退…）                    ← [g]
```

数字稳定性：延迟差属正常噪声，单轮 5 样本方向可反转，应多轮取中位数再比较。cached_tokens 是本次样本数值，仅在端点暴露该字段时打印。

运营实录：当日 15:50-18:19 该路由曾不可用（错误三层可辨：网关冷却→账号受限→HTTP 402），10 次尝试均如实退出 1，其中一次冷却重试真实等待 901s；~18:22 自行恢复后取得上表数据。本地 mock 已对全部回退分支做过回归（非流式/流式、冷却等待、回退触发/不触发/耗尽、20 分钟边界）。

## 观察什么

- 看输出 [a]：A 组单请求 3058 tokens、4604 ms，是稳定前缀基线。system 确定性生成，组内前缀逐 token 相同。
- 看输出 [b]：B 组该请求 3062 tokens，与 A 组同序号请求完全相同。顺序不影响 token 数，失配只发生在缓存不在分词。
- 看输出 [c]：两组合计 15301=15301，逐请求 3058/3061/3061/3059/3062 一一相同。先排除序列化与分词混杂变量，剩余差异只能来自前缀失配。
- 看输出 [d]：B 均值/中位 8909/8823 ms，慢 +902 ms。失配后重算范围从新增消息扩大到整个工具区段之后（书 L572）。改成随机洗牌失配照旧发生。
- 看输出 [e]：cached_tokens A 14720 > B 13824。这是比延迟更直接的复用证据，方向同书 L572 的 Cache% 腰斩；直读要看组内逐请求模式，不能只看合计。
- 看输出 [f]：受限时自动改走 auto-fast，数据照常产出。运营连续性优先，数据来源如实打印。
- 看输出 [g]：回退后读数要带「换路由」背景。同一字段在不同路由语义不同（故障期 auto-fast 曾两组相等）；端点不暴露字段时，只能靠多轮中位数抑制负载噪声。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 工具集变化的落点 | 每轮全量重发 tools 并故意换序 | declareToolChanges 把差量追加为新 system 消息 | 追加不重写前缀，失配点在历史末尾（L463） |
| 缓存观测 | 延迟代理 + 机会式读 cached_tokens | cache-stats.ts 显式账户：TTL、噪声地板、成本折算 | 能直读字段就不用延迟当代理（L586） |
| 工具定义进上下文 | 仿书写的 OpenAI function schema | Tool 接口 + normalizeContext 折叠为前置 system 消息 | 协议层不同，但都进每次重发的前缀 |
| 前缀组装 | 平面消息数组，可控对照 | 树形 session 活动分支组装 | 生产混杂变量多，demo 才能隔离因果链 |

出处：书 chapter2.md L123-153（工具 schema）、L448（实验 2-1）、L452-466、L454、L554-558、L460-464（三铁律）、L562、L566、L572（实验 2-3）、L580（计时口径）、L582-589；Pi agent-loop.ts:332-384（declareToolChanges，文档串 :333-341、插入 :368-371）、cache-stats.ts:8-31、ai/types.ts:800-814。
