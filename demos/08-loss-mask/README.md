# 08-loss-mask —— SFT loss masking：只给助手生成的 token 计分

## 30 秒版本

**一句话定理**：计分位置是数据构造决策——只给助手生成物，环境反馈计 0 分。

```mermaid
flowchart LR
    A["OpenAI 格式样本 7 条消息"] --> B{"role 是 assistant？"}
    B -->|"是"| C["content + tool_calls 计分"]
    B -->|"否"| D["system/user/tool mask=0"]
    D --> E["仍进上下文参与前向计算"]
    C --> F["正确 mask：监督 118/242 = 48.8%"]
    A --> G["反例 naive：订单 JSON 也计分"]
    G --> H["监督 198/242 = 81.8%，差值 80"]
```

**开始前你需要知道的 3 件事**

- 铁律：把订单内容也标作助手输出，会教模型自己续写本该由订单系统提供的信息（chapter8.md L54）。
- 只对模型生成的推理、调用参数和回答计入损失，屏蔽环境反馈位置（chapter8.md L631）。
- loss masking 只回答"学什么"；数据覆盖与质量仍由示范集合决定（chapter8.md L56）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行（v26.4.0 实测）。v22.6–v22.17 加 `--experimental-strip-types`，更早需手工去类型转 `.mjs`。
- 不需要本地 LLM 服务：纯确定性计算（needsLLM=false），零网络、零随机。
- fixture 内联在 `fixture/sample.json`：OpenAI `{"messages":[...]}` 格式（08-sft-export 的输出格式），本 demo 不读其产物。

## 后做什么

```bash
cd agent-lab/demos/08-loss-mask
node main.ts
```

零依赖、零参数。退出码：全过 0，任一断言失败 1。

## 会得到什么结果

真实运行（exit 0）输出要点，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
[1] 读入 7 条消息：system→user→assistant→tool→assistant→user→assistant
[2] m2 监督文本 = 按固定键序序列化的 tool_calls：
    {"name":"get_order","arguments":{"orderId":"ORDER-1001"}}           ← [a]
[3] 逐消息计分：m0 system 21 train=0(0.0%)  m1 user 15 train=0          ← [b]
    m2 assistant 57 train=57(100.0%)  m3 tool 80 train=0(0.0%)          ← [c]
    m4 37 train=37(100.0%)  m5 user 8 train=0  m6 24 train=24(100.0%)
[4] 正确 mask 汇总：总字符 242，监督 118，占比 48.8%                    ← [d]
[5] 反例 naive：监督 198（81.8%），naive−correct = 80 = m3 全部字符     ← [e]
    把订单 JSON 计入监督 = 教模型自己续写本该由订单系统提供的信息
[6] 4/4 断言全过 → PASS / demo 完成
```

数字稳定性：纯本地确定性输出，数字逐次可复现。

## 观察什么

- 看输出 [a]：监督文本是序列化后的 tool_calls JSON，属 L54 圈出的"工具名和参数"（chapter8.md L54）。
- 看输出 [b]：m2（调用参数）与 m4/m6（答复）均全额计分，两段生成物同等对待。
- 看输出 [c]：同为 JSON，m3（环境返回的订单，80 字符）计 0 分。仍参与前向计算，只是不计分（chapter8.md L631）。
- 看输出 [d]：整条轨迹只有 48.8% 字符参与损失。环境写的订单 JSON 比模型任何一段都长，mask 决定一半以上字符是否更新参数。
- 看输出 [e]：错标恰好污染"环境反馈"整块（81.8% vs 48.8%）。把 m3 content 改长改短，差值应严格跟随（chapter8.md L54）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 计分位置 | assistant 生成物计分，system/user/tool 计 0 分 | 不做损失计算——Pi 是推理期 harness，无训练实现 | mask 属训练期，消费消息类型 |
| 生成物归类 | 文本与序列化 tool_calls 同等计分 | AssistantMessage 聚合 TextContent/ThinkingContent/ToolCall（ai types.ts:609-611） | 生成物在类型上独立成类 |
| 反馈归类 | role:"tool" 消息计 0 分 | ToolResultMessage 独立承载反馈，带 toolCallId 回指（ai types.ts:664-668） | 类型分开即可按类型定 mask |
| 上下文边界 | 全部消息都进上下文 | sessionEntryToContextMessages 定上下文入口（:439-466） | 先定上下文，再定计分位置 |

边界：Pi 无任何训练实现，本 demo 展示训练期消费这批类型化消息时应有的 mask 规则。错标后果可量化——本例 1/3 的监督信号（80/242）本不该存在，模型会被推向"续写订单系统输出"的失败模式。真实训练按 tokenizer 的 token 计分，模板特殊 token 是否计分是实现细节。

出处：chapter8.md L54、L56、L631；Pi `pi/packages/ai/src/types.ts`——:609-611（AssistantMessage）、:664-668（ToolResultMessage）；`pi/packages/coding-agent/src/core/session-manager.ts:439-466`（sessionEntryToContextMessages）。
