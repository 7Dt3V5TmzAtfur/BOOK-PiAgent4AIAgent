# 04-tool-pipe —— 工具管道验证：JSON Schema 校验 + coerce 修复 + 工具结果三通道分发

## 目标是什么

验证书中「参数越复杂，传递方式越重要：结构化工具调用用 JSON Schema 描述输入，类型/格式之外的校验由 Harness 检查；参数不合法时返回**具体字段与错误原因**，让模型修正后重新提交；参数保真要求把模型提交的参数与执行端实收的参数放在一起对照」——demo 内联约 80 行最小 agent 循环（tools 声明 → 解析 tool_calls → role=tool 回传 → 循环），外加一层工具管道：`registerTool` → `validateAndCoerce`（先 coerce 再校验，错误块照 pi 格式）→ `execute` 返回 `{content, details, structuredContent}` 三通道，只有 content 回到模型。出处 `ai-agent-book/book/chapter4.md:63`（JSON Schema 描述输入、Harness 检查）、`chapter4.md:106-116`（参数保真：L108 定义、L116「把模型生成的参数、传递后的参数……放在一起对照」「写清转换规则，并返回实际采用的值」）、`chapter4.md:341`（「参数不合法时，返回具体字段与错误原因，让模型修正后重新提交」）。

## 先做什么

- **Node ≥ 23.6**（原生运行可擦除 TS）：`node --version` 确认；本 demo 在 **Node v26.4.0** 上验证通过。零依赖，无需 `npm install`。
- **本地 LLM 服务**（阶段二需要）：OpenAI 兼容 `http://127.0.0.1:3065/v1`（key `123456789`，模型 `sn-deepseek-v4-1-flash-1017`），须支持 tool_calls。预检：`curl -s http://127.0.0.1:3065/v1/models`。API 不可达时阶段一（确定性）照常执行，阶段二如实标注「未运行」并照常退出 0（规格指定无数据回退，不伪造登记）。
- 无 sandbox：演示工具 `register_attendee` 只写内存台账，不做文件操作、不起子进程。文件说明：`main.ts`（单文件全部逻辑，374 行）、`README.md`。
- 与规格的三处偏差（均为实现细节，机制不变）：
  1. **阶段二加了一条系统提示**（`main.ts` `runStageTwo` 内：「直接调用工具办理、报错后按提示修正重试」）。原因：首次用规格原文用户消息实测，该模型选择向用户追问工号格式而不发起 tool_call，回路无法触发；用户消息保持规格原文「给 Alice 登记参会资格，42 岁，工号 27」不变，指令放在 Harness 一侧。
  2. **阶段一第 ① 组**在规格 `{age:"42"}` 基础上补齐必填的 name/employee_id 合法值：管道先 coerce 再校验，coerce 轨迹无条件打印（`main.ts:251-252`；`validateAndCoerce` 校验失败时也随错误一起返回 changes，`main.ts:177`），缺必填时 ① 组会先打出 age 修复轨迹、再接 required 错误块；补齐后 ① 组呈现为「校验: 通过」的纯成功案例——coerce 修复本身足以让调用过闸，与 ②③ 组的失败案例形成对照。
  3. **工具 schema 加了可选的 tags/note 属性**，让 coerce 三条规则中另外两条（单值包装、可选属性 null 丢弃）也能在真实工具上观察到（第 ④⑤ 组）。

## 后做什么

```bash
cd agent-lab/demos/04-tool-pipe
node main.ts            # 全自动两阶段跑完，退出码 0
```

可选参数：无（LLM 常量在 `main.ts` 顶部，改 `BASE_URL`/`MODEL` 可换服务）。总时长取决于模型响应速度，两次自查均远低于 2 分钟。

## 会得到什么结果

真实运行（Node v26.4.0，本地服务）输出要点，逐条对应：

- **[1.1] coerce 修复轨迹**：喂 `{"name":"Carol","age":"42","employee_id":"EMP-0001"}` → `coerce 轨迹: age: string "42" → integer 42` → 校验通过，执行端实收 `{"name":"Carol","age":42,...}`。
- **[1.2] 校验拒绝轨迹**：喂 `age:"abc"` → coerce 无修改 → 打印错误块（点号路径 + 原始参数）：
  `Validation failed for tool "register_attendee":` / `  - age: expected integer, got string "abc"` / 空行 / `Received arguments:` / 原始参数 JSON。
- **[1.3] required 缺失路径**：喂 `{}` → 错误块列出 `  - name: required property "name" is missing`（以及 age、employee_id 两条）。
- **[1.4] 单值包装**（规则②）：`tags:"vip"` → `coerce 轨迹: tags: string "vip" → array（单值包装为一项）` → 实收 `"tags":["vip"]`，校验通过。
- **[1.5] 可选属性 null 丢弃**（规则①）：`note:null` → `coerce 轨迹: note: null → （可选属性上的 null，已丢弃）` → 实收参数中无 note，校验通过。
- **[2.x] agent 循环**（两次自查命中两个分支，各一次）：
  - **自我修正分支**：[2.1] 模型提交 `employee_id:"27"` → pattern 校验失败，错误块以 isError 工具结果回传（`role=tool` 消息）；[2.2] 模型改交 `EMP-0027` → 管道通过 → 真实登记；[2.3] 模型不再发 tool_call，最终回答里明确复述「27 → EMP-0027」的修正。
  - **首轮即通过分支**：模型首轮直接交 `EMP-0027` → 一次通过 → 打印注记「模型首轮即提交了合法参数（首轮即通过），未经历『校验错误→修正』回路」。
- **三通道各打印一遍**：content（发给模型）`"已登记 Alice（EMP-0027）"`；details（日志/UI）`{"attendee":{...},"timestamp":"..."}`；structuredContent（程序用）`{"registered":true,"id":"EMP-0027"}`，且按 outputSchema 复检通过；回传消息行标注 `是否泄漏 details/structuredContent: false`，其 JSON 里只有 `role`/`tool_call_id`/`content` 三个字段。
- **[3] 最终台账**：`#1 {"attendee":{"name":"Alice","age":42,"employee_id":"EMP-0027"},"timestamp":...}`（自我修正分支下成功登记 1 条；阶段一只有校验轨迹、不执行、不入账）。结尾打印「demo 完成」。

## 观察什么

- **coerce 与校验的顺序**：`"42"` 被修复放行、`"abc"` 被拒绝——先 coerce 再校验（pi 的 `validation.ts:59` 用 `coerce:true` 编译的 validator `parse`）。盯住 coerce 轨迹是否可见：修复必须是显式打印的，否则参数保真无从对照（`chapter4.md:116`）。
- **错误信息形态与修正轮数**：点号路径 + 原始参数（错误块格式照 pi `validation.ts:64-66`，JSON Pointer → 点号路径照 `validation.ts:20-28`）。对应书中「具体字段与错误原因」（`chapter4.md:341`）——本次模型收到 `employee_id` 的 pattern 错误后一轮内改对；可实验：把错误块换成一句模糊的「参数不合法」，观察修正轮数是否增加。
- **参数保真对照**：每轮并排打印「模型 tool_call 原始 arguments」与「执行端实收参数（coerce 后）」（`chapter4.md:108-116`）。权衡：coerce 用一层 Harness 转换换掉一次「模型改参重发」的往返，代价是执行端所见与模型所提交不再逐字节相同——所以书里要求「写清转换规则，并返回实际采用的值」（L116）。
- **三通道分流**：content 进模型上下文，details/structuredContent 不回传（对照 pi `types.ts:429-433` 注释「Not sent to the model; content remains the model-facing result」）。可对比：若把 structuredContent 也塞进 role=tool，上下文将多出与模型决策无关的机器字段。
- **模型行为的不确定性**：首轮直接合法 vs 首轮 `"27"` 再修正——两个分支 demo 都有收尾注记，多次运行可对比修正成本（多一轮 LLM 调用 + 多一条错误块上下文）。
- **API 不可达路径**（设计行为，本次自查未触发）：阶段二打印「未运行（LLM API 不可达或调用失败）」+ 失败原因，阶段一与台账照常输出。

## 学习到了什么

- **机制**：工具管道 = 声明（JSON Schema 描述输入，`chapter4.md:63`）+ 检查（Harness 先 coerce 后校验）+ 反馈（字段级错误块回传，`chapter4.md:341`）+ 分发（content/details/structuredContent 三通道）。校验错误的回传是 agent 自我修正的燃料：demo 里模型看到 `  - employee_id: string does not match pattern ^EMP-\d{4}$` 后，一轮内把 `"27"` 补成 `EMP-0027`。
- **权衡**：① coerce 提升容错但引入静默改写——「意思对但类型错」的调用免一次往返，但修复必须留轨迹，否则模型与执行端对参数的理解悄悄分叉；② 错误信息质量决定修正轮数——路径+原因+原始参数让模型「知道执行端究竟收到了什么，才能改对下一次调用」（`chapter4.md:116`）；③ structuredContent 不进上下文：为程序化调用者保留机器可读结果、不占模型 token，但模型只看得到 content 的措辞——content 写什么直接决定模型下一步。
- **边界**：demo 的 coerce 只实现三条最常用规则（`"42"`→42、单值包装、可选属性 null 丢弃），且 integer 要求解析结果本身是整数（`"3.5"` 不转）；pi 的 `coerce.ts` 按三遍 pass 实现（可选 null 丢弃 → TypeBox Value.Convert 转换规则 → 按 type 基本转换），见 `pi/packages/schema/src/coerce.ts:1-18`，还处理 `$ref`/`anyOf`/`oneOf`/`enum`、copy-on-write 与防循环重入（`coerce.ts:29-43` 的 entered/memo/cuts）——demo 均未做。demo 校验仅 required/type/pattern/minMax 且每次递归遍历；pi 用 pi-schema 编译完整 JSON Schema，并以 WeakMap 按 schema 缓存编译结果（`pi/packages/ai/src/utils/validation.ts:5-18`，注释说明工具 schema 长期存活）。
- **Pi 对照（工业实现与 demo 的差异）**：pi 的 `validateToolArguments` 在校验失败时抛 Error（`validation.ts:68`），由 agent 运行时把异常转成 isError 工具结果；demo 在管道层直接构造错误内容并放进 role=tool 消息。pi 的 `AgentTool` 接口还提供 `prepareArguments` 兼容垫片（`pi/packages/agent/src/types.ts:481-485`，在 schema 校验前做参数适配——demo 的 coerce 层相当于站在这个位置）与 `outputSchema`（`types.ts:486-490`，demo 在 execute 返回后按它复检 structuredContent）；`AgentToolResult` 的三通道与 isError 语义见 `types.ts:424-446`（isError：模型把 content 当错误结果看，details/structuredContent 仍留给 UI 与程序，`types.ts:436-439`）。demo 的 agent 循环约 80 行，不含流式增量、中断与并行工具执行（pi 的 `executionMode`，`types.ts:503-510`）。
