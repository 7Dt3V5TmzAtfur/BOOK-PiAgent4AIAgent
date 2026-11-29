# 01-loop —— 用真实 LLM 跑通 ReAct 核心循环（第 1 章 demo）

## 30 秒版本

**定理**：每轮把稳定前缀与累积历史整体重发；回复不含 `tool_calls` 即停止。

```mermaid
flowchart TB
    A["组装上下文：稳定前缀 + 全量历史"] --> B["请求模型"]
    B --> C{"回复含 tool_calls？"}
    C -- "有" --> D["逐个执行工具"]
    D --> E["按 tool_call_id 回填结果"]
    E --> A
    C -- "无" --> F["输出最终回答，停止"]
```

**开始前你需要知道的 3 件事**

- 上下文 = 相对稳定前缀（系统提示词 + 工具定义）+ 累积历史，每次调用整体重发（chapter1.md L204/L174）。
- 模型靠 `tool_call_id` 把自己的调用与观测对上号，并行调用也不例外（chapter1.md L120/L208）。
- 相互独立的调用可并行执行；推理与行动随观测交替（chapter1.md L223/L198）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。22.6–23.5 加 `--experimental-strip-types`，更早版本不支持。
  - 规格原文写 `main.mjs`；按平台约定实现为 `main.ts`（零依赖单文件），机制一致。
- **需要本地 LLM 服务**：OpenAI 兼容 `/chat/completions`（非流式、支持 tool_calls）。默认 `http://127.0.0.1:3065/v1`，Bearer `123456789`，模型 `sn-deepseek-v4-1-flash-1017`。
- **无模拟回退**：API 不可达或鉴权失败时如实报错，退出码 1。

## 后做什么

```bash
node /Users/a/Downloads/agent-book/agent-lab/demos/01-loop/main.ts
```

- 环境变量可覆盖内置常量：`AGENT_LLM_BASE_URL`、`AGENT_LLM_API_KEY`、`AGENT_LLM_MODEL`。
- 指向不存在的端口可观察失败路径。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] 机制：ReAct 循环（chapter1.md L210-227）—— 每轮上下文 = 稳定前缀(系统提示词+工具定义)
    + 累积消息历史（L204）；模型回复不含 tool_calls 即为停止条件（L220-221）
[2] 任务: 「现在几点？北京和上海今天天气怎么样？该穿什么？」
    工具: get_current_time、get_weather | tool_choice=auto | 上限 10 轮
[轮1] messages=2条 → 请求模型                                     ← [a]
模型思考: ……（reasoning 原文略，对应书 L198 的 reasoning 字段）
执行 get_current_time({}) → {"datetime":"2026-11-28 10:00:00","timezone":"Asia/Shanghai"}
执行 get_weather({"city": "北京"}) → {"temp":28,"sky":"晴"}
执行 get_weather({"city": "上海"}) → {"temp":22,"sky":"多云"}            ← [b]
[轮2] messages=6条 → 请求模型                                     ← [c]
模型文本: ……（时间、两地天气与穿衣建议表格）
[停止] 模型未请求工具                                            ← [d]
最终回答: ……（同上文本）
[3] 统计: 总轮数=2 | 模型调用次数=2 | 工具调用次数=3                    ← [e]
demo 完成

# 失败路径（AGENT_LLM_BASE_URL=http://127.0.0.1:9 时，退出码 1）
[错误] LLM API 请求失败（网络/超时）: fetch failed                     ← [f]
```

骨架行（[1][2][轮N][停止][3]）与退出码稳定；思考与回答的文字、每轮发出的调用数因模型而异（实测本模型第 1 轮一次发出 3 个调用）。

## 观察什么

- 看输出 [a][c]：messages 由 2 条增至 6 条，每轮携带全量历史（chapter1.md L174）。轮 2 回填后历史实为 7 条，由 `main.ts:175` 的 push 推算——循环随即停止、不再打印。没有累积历史，进度无法积累（实验 1-1「移除历史消息」组，L188）。
- 看输出 [b]：三条执行行的顺序与模型发出调用的顺序一致，结果按 `tool_call_id` 回填（chapter1.md L120/L208）。demo 只打印名字与参数（`main.ts:210`），ID 仅在 `main.ts:212` 使用，核对需自行加日志。
- 看输出 [b][d]：第 1 轮基于推理请求工具，第 2 轮基于观测直接作答——推理与行动交替（chapter1.md L198）。独立调用一次发出，demo 顺序执行以便阅读（L223）。
- 看输出 [d]：无 `tool_calls` 即停止（chapter1.md L220-221）。10 轮上限只是兜底（L210：生产系统需要真正的验证与退出机制）。
- 看输出 [e]：总轮数 = 模型调用次数 = 2。两个计数出现偏差，说明循环骨架被改动。
- 看输出 [f]：失败路径如实报错、无模拟。把 user 消息城市改为「广州」可注入 `{"error":"未知城市"}`，观察模型用错误观测调整行为（chapter1.md L156）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 循环骨架 | for 循环五步：组装 → 请求 → 回填 → 执行 → 停止 | runLoop 双 while（agent-loop.ts:172-330），继续条件 = 还有工具结果或排队消息（how-pi-works.md:11） | pi 支持中途消息注入，停止条件更宽 |
| 停止控制 | 只看有无 `tool_calls` | `stopReason`（error/aborted/length）参与循环控制（agent-loop.ts:254/:276-281） | 生产需区分失败、中止与截断 |
| 工具执行 | 同步查表函数，顺序执行 | 参数校验（agent-loop.ts:736）、顺序/并行调度（:529-532）、可终止（:718-724） | 真实工具有副作用，需校验与取消 |
| 截断处理 | 无 | `stopReason=length` 时整批调用判失败（agent-loop.ts:276-278） | 防止截断消息里的调用继续执行 |
| 上下文形态 | 平面数组，每轮全量重发 | 树形 session 的活动分支（how-pi-works.md:5） | 分支可回溯，历史持久化 |
| 中途注入 | 无 | steering/follow-up/compaction/事件流（agent-loop.ts:185/:194-217/:311-317） | demo 无中途输入，骨架可简化 |

边界：工具是固定数据的查表函数，无真实环境效应；停止依赖模型自觉，失控只有轮数上限兜底；全量重发换来进度完整，代价是窗口与成本，长会话需压缩（chapter1.md L166）。

出处：书 `ai-agent-book/book/chapter1.md` L120/L156/L166/L174/L188/L198/L204/L210-227（伪代码 L213-227，`main.ts` 注释逐行对应）、L223-226；`main.ts:175/:210/:212`；Pi `pi/packages/agent/src/agent-loop.ts:172-330`（runLoop 双 while；批量执行与回填 :267-287，结果逐条 push :283-286；hasMoreToolCalls 翻转 :271/:281）、`:254、:276-278、:529-532、:718-724、:736、:185、:194-217、:311-317`；`pi/packages/coding-agent/docs/how-pi-works.md:5、:9-13`（请求由 system prompt、活动分支历史与工具定义组装）。
