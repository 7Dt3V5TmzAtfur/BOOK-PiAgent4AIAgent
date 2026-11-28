# 08-loss-mask — SFT loss masking

## 目标是什么

验证书中 **loss masking（损失屏蔽）** 机制：SFT 计算损失时只给"部署时要由助手生成的 token"计分——发起查询的工具名与参数、拿到订单后的答复；系统指令、用户问题和工具返回的订单内容一律是上下文、计 0 分，并用反例展示"把订单内容也标作助手输出"会教模型自己续写本该由订单系统提供的信息。
（出处：`ai-agent-book/book/chapter8.md` L54；环境反馈屏蔽与"反馈仍作为上下文参与后续计算"见同文件 L631。）

## 先做什么

- **Node ≥ 23.6**（类型剥离默认开启，`node main.ts` 直接运行；本 demo 在 **Node v26.4.0** 实测通过）。类型剥离自 v23.6.0 / v22.18.0 起默认启用（nodejs.org/api/typescript.html 版本史）；v22.6–v22.17 需显式 `node --experimental-strip-types main.ts`，直接运行会报 `Unknown file extension ".ts"`；v22.0–22.5 及更早版本无类型剥离支持，需先手工去类型注解转 `.mjs`。旧版边界行为系上游文档口径，本机仅 v26.4.0 无法实测；此口径与仓内 01-loop/02-state-bar/03-rag/04-guardrails/05-orchestration/08-sft-export 各 README 的「Node ≥ 23.6」一致。
- **不需要**本地 LLM 服务：本 demo 是纯确定性计算（`needsLLM: false`），无网络请求。

## 后做什么

```bash
cd agent-lab/demos/08-loss-mask
node main.ts
```

零依赖、零参数、无随机。fixture 内联在 `fixture/sample.json`（OpenAI chat 格式 `{"messages":[...]}`，即 08-sft-export 的输出格式，本 demo 不读其产物）；退出码：全过 0，任一断言失败 1。

## 会得到什么结果

真实运行 `node main.ts` 的输出要点（逐条来自实测）：

- `[1]` 读入 7 条消息，角色序列 `system → user → assistant → tool → assistant → user → assistant`。
- `[2]` m2 的监督文本 = 按固定键序序列化的 tool_calls：`{"name":"get_order","arguments":{"orderId":"ORDER-1001"}}`。
- `[3]` 逐消息计分（correctMask）：`m0 role=system chars=21 train=0(0.0%)`、`m1 role=user chars=15 train=0(0.0%)`、`m2 role=assistant chars=57 train=57(100.0%)`（工具调用 JSON 全额计分）、`m3 role=tool chars=80 train=0(0.0%)`（订单 JSON 是上下文）、`m4 chars=37 train=37(100.0%)`、`m5 chars=8 train=0(0.0%)`、`m6 chars=24 train=24(100.0%)`。
- `[4]` 正确 mask 汇总：总字符数=242，监督字符数=118，占比 48.8%。
- `[5]` 反例对比：naive 监督总数=198（占比 81.8%），naive−correct 差值=80，恰等于 m3(tool) 字符数；并打印结论行"把订单 JSON 计入监督 = 教模型自己续写本该由订单系统提供的信息（chapter8.md L54）"。
- `[6]` 4 条断言全部 ✓ → `4/4 全过 → PASS`，结尾 `demo 完成`，退出码 0。

## 观察什么

- **两类消息的计分对比**：同为 JSON 字符串，m2（assistant 生成的调用参数，57 字符）train=100%，m3（环境返回的订单 JSON，80 字符）train=0%——对应 L631"只对模型生成的推理、调用参数和回答等动作计入损失，屏蔽环境反馈对应的位置"。
- **监督占比**：正确 mask 下整条轨迹只有 48.8% 的字符参与损失；这条轨迹里环境写的订单 JSON（80 字符）比模型写的任何一段都长，mask 决策直接决定一半以上的字符是否更新参数。
- **反例差值**：naive−correct = 80 = m3 全部字符，即错标恰好污染"环境反馈"这一整块；naive 占比 81.8% vs 正确 48.8%。对应 L54 铁律："若把订单内容也标作助手输出，就会教模型自己续写本该由订单系统提供的信息"。
- **两段生成物同等对待**：m2（工具调用）与 m4/m6（答复）在两种 mask 下均全额计分——L54 圈出的正是"发起查询时的工具名和参数"与"拿到订单后的答复"这两段。
- 可改动实验：把 fixture 里 m3 的 `content` 改长/改短，`[5]` 的差值应严格跟随 m3 字符数（断言 4 会守住这一点）。

## 学习到了什么

- **机制**：SFT 沿用负对数似然，但"对哪些位置算损失"是数据构造决策——assistant 生成物（文本 + 序列化后的 tool_calls）逐字符 mask=1，system/user/tool 逐字符 mask=0；环境反馈仍进入上下文参与前向计算，只是不计分。错标的后果是可量化的：本例中 1/3 的监督信号（80/242）本不该存在，模型会被推向"续写订单系统输出"的失败模式。
- **权衡**：mask 粒度是"信号纯度 vs 数据利用率"——正确 mask 丢掉 51.2% 的字符不作监督（这些位置的信息通过条件上下文仍然影响模型），换来的是模型只对"自己负责的决策"负责（L631：若把报错文本也计入策略损失，更新就会混入"生成环境输出"的目标，偏离模型实际负责的决策）。
- **边界**：本 demo 用字符级 tokenize 把"监督单位"具象化；真实训练里 mask 以 tokenizer 的 token 为单位，且 assistant 消息前后还有聊天模板/工具模板的特殊 token，它们是否计分是实现细节（常见做法是只对 assistant 段生成的内容计分）。另外 loss masking 只回答"学什么"，不回答"学得好不好"——数据覆盖与质量仍由示范集合决定（L56）。
- **Pi 对照**：工业实现把"生成物 vs 环境反馈"做进了消息类型系统——`pi/packages/ai/src/types.ts:609-611` 的 `AssistantMessage` 把模型生成物（`TextContent | ThinkingContent | ToolCall`）都挂在 assistant 消息上；`pi/packages/ai/src/types.ts:664-668` 的 `ToolResultMessage` 用独立的 `role: "toolResult"` 类型承载环境反馈（带 `toolCallId` 回指）。类型上分开，意味着下游做训练数据导出或上下文重组时可以按类型决定 mask/投影，而不必靠字符串猜测。`pi/packages/coding-agent/src/core/session-manager.ts:439-466` 的 `sessionEntryToContextMessages` 则决定哪些 entry 参与上下文（纯展示/状态 entry 不参与）——即"先决定什么进入上下文，再决定哪些位置计损失"，与本 demo 中"上下文（全部消息）⊂ 但监督（仅 assistant）"的层次一致。差异：Pi 是推理期 harness，不做损失计算；本 demo 展示的是训练期消费这批类型化消息时应有的 mask 规则。
