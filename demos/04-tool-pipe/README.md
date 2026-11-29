# 04-tool-pipe —— 工具管道：coerce 修复 + Schema 校验 + 结果三通道分发

## 30 秒版本

**定理**：工具参数先 coerce 修复再校验，字段级错误回灌，结果按三通道分流。

```mermaid
flowchart TB
    A["模型 tool_call 参数"] --> B["coerce 修复（留轨迹）"]
    B --> C{"JSON Schema 校验"}
    C -- "失败" --> D["字段级错误块"]
    D --> E["role=tool 回传模型"]
    E --> A
    C -- "通过" --> F["execute 执行"]
    F --> G["content → 模型上下文"]
    F --> H["details → 日志/UI"]
    F --> I["structuredContent → 程序"]
```

**开始前你需要知道的 3 件事**

- 结构化工具调用用 JSON Schema 描述输入，类型/格式之外的校验由 Harness 检查（chapter4.md L63）。
- 参数不合法时返回具体字段与错误原因，让模型修正后重新提交（chapter4.md L341）。
- 参数保真：把模型提交的参数与执行端实收参数放在一起对照（chapter4.md L108/L116）。

## 先做什么

- **Node ≥ 23.6**（本 demo 在 v26.4.0 实测）；22.6–23.5 加 `--experimental-strip-types`。零依赖，无需 `npm install`。
- **阶段二需本地 LLM**：OpenAI 兼容 `http://127.0.0.1:3065/v1`，须支持 tool_calls；预检 `curl -s http://127.0.0.1:3065/v1/models`。API 不可达时阶段一照常执行，阶段二如实标注「未运行」并退出 0（规格约定不伪造登记）。
- 无 sandbox：工具 `register_attendee` 只写内存台账。与规格的三处偏差（实现细节，机制不变）：
  1. 阶段二加一条系统提示「直接调用办理、报错后修正重试」——规格原文用户消息下模型会向用户追问而不发 tool_call；用户消息保持原文，指令放 Harness 一侧。
  2. 阶段一第①组补齐 name/employee_id 合法值——缺必填会先打 age 修复轨迹再接 required 错误；补齐后①组呈现为「校验: 通过」纯成功案例，与②③组失败对照。
  3. 工具 schema 加可选 tags/note——让单值包装、null 丢弃两条 coerce 规则也能观察到（第④⑤组）。

## 后做什么

```bash
cd agent-lab/demos/04-tool-pipe && node main.ts    # 两阶段全自动，退出码 0
```

- 无可选参数；LLM 常量在 `main.ts` 顶部（改 `BASE_URL`/`MODEL` 可换服务）。总时长取决于模型响应，实测远低于 2 分钟。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
== 阶段一：管道五组参数 ==
[1.1] 喂 {"name":"Carol","age":"42","employee_id":"EMP-0001"}
  coerce 轨迹: age: string "42" → integer 42                        ← [a]
  校验: 通过  |  执行端将看到的参数（coerce 后）: {"name":"Carol","age":42,…}
[1.2] 喂 age:"abc"
Validation failed for tool "register_attendee":                     ← [b]
  - age: expected integer, got string "abc"
Received arguments: {…原始参数…}
[1.3] 喂 {} →   - name: required property "name" is missing         ← [c]
[1.4] tags:"vip" → coerce 轨迹: 单值包装为一项 → 实收 "tags":["vip"]
[1.5] note:null → coerce 轨迹: 已丢弃 → 实收参数中无 note
== 阶段二：agent 循环（自我修正分支） ==
[2.1] 模型提交 employee_id:"27" → pattern 校验失败
  - employee_id: string does not match pattern ^EMP-\d{4}$          ← [d]
[2.2] 模型改交 EMP-0027 → 管道通过 → 真实登记
[2.3] 三通道：content="已登记 Alice（EMP-0027）"（发给模型）
      details={"attendee":{…}}（日志/UI）
      structuredContent={"registered":true,"id":"EMP-0027"}（程序用，按 outputSchema 复检通过） ← [e]
      回传消息行标注 是否泄漏 details/structuredContent: false        ← [f]
（API 不可达分支：阶段二打印「未运行」+ 失败原因，阶段一与台账照常） ← [g]
[3] 最终台账: #1 {"attendee":{"name":"Alice","age":42,"employee_id":"EMP-0027",…}}
    阶段一只有校验轨迹、不执行、不入账；结尾打印「demo 完成」
```

阶段一输出逐字节确定；阶段二轨迹随模型行为变化——两次自查分别命中「自我修正」与「首轮即通过」两个分支（后者打印注记「模型首轮即提交了合法参数，未经历『校验错误→修正』回路」）。

## 观察什么

- 看输出 [a]：`"42"` 被修复放行——先 coerce 再校验（pi 用 `coerce:true` 编译 validator，validation.ts:59）；修复留显式轨迹否则保真无从对照（chapter4.md L116）。权衡：省一次「改参重发」往返，代价是两端所见不再逐字节相同。
- 看输出 [b][c]：错误块是点号路径 + 原因 + 原始参数（validation.ts:64-66，路径转换 :20-28）——对应「具体字段与错误原因」（chapter4.md L341）；错误信息质量决定修正轮数。
- 看输出 [d]：模型收到 pattern 错误后一轮内改对——校验错误的回传是自我修正的燃料。可实验：把错误块换成模糊的「参数不合法」，观察修正轮数是否增加。
- 看输出 [d]：另一分支「首轮即通过」同样有收尾注记——多次运行可对比修正成本：多一轮 LLM 调用 + 多一条错误块上下文。
- 看输出 [e][f]：content 进模型上下文，details/structuredContent 不回传（types.ts:429-433 注释「Not sent to the model」）——若把机器字段塞进 role=tool，上下文将多出与决策无关的内容。
- 看输出 [g]：API 不可达是设计行为而非回退伪造（本次自查未触发）——阶段一与台账照常输出，阶段二如实标注未运行并退出 0。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| coerce 规则 | 三条常用规则："42"→42、单值包装、可选 null 丢弃 | pi-schema 三遍 pass，另处理 $ref/anyOf/enum 与防循环（coerce.ts:1-18、:29-43） | demo 取最小集，Pi 面对任意 JSON Schema |
| 校验器缓存 | 每次递归遍历 schema | WeakMap 按 schema 缓存编译结果（validation.ts:5-18） | 工具 schema 长期存活，编译一次反复用 |
| 失败形态 | 管道层构造错误内容进 role=tool | validateToolArguments 抛 Error，运行时转 isError 结果（validation.ts:68） | 同样把失败交给模型，层级不同 |
| 参数适配位 | coerce 层即适配位 | prepareArguments 垫片，校验前适配（types.ts:481-485） | demo 相当于站在同一位置 |
| 结果通道 | 三通道 + 泄漏自检 | AgentToolResult 三通道与 isError 语义（types.ts:424-446、:436-439） | content 面向模型，机器结果留 UI/程序 |
| 输出复检 | 按 outputSchema 复检 structuredContent | outputSchema 声明机器结果形状（types.ts:486-490） | 程序化调用者需要可校验契约 |

边界：demo 校验仅 required/type/pattern/minMax，integer 要求解析结果本身是整数（`"3.5"` 不转）；agent 循环约 80 行，不含流式增量、中断与并行工具执行（executionMode，types.ts:503-510）。

出处：书 `chapter4.md` L63、L106-116（L108 参数保真定义、L116「写清转换规则，并返回实际采用的值」）、L341；Pi `pi/packages/ai/src/utils/validation.ts:5-18、:20-28、:59、:64-66、:68`、`pi/packages/schema/src/coerce.ts:1-18、:29-43`、`pi/packages/agent/src/types.ts:424-446、:429-433、:436-439、:478、:481-485、:486-490、:503-510`。
