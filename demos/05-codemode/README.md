# 05-codemode —— 受限代码执行器：run_code 单工具

## 目标是什么

验证书中"代码是通用 Agent 的元能力"与 codemode 的上下文经济学机制：LLM 的唯一工具是 `run_code({code})`，宿主把 `code` 作为 async 函数体放进 `node:vm` 沙箱执行；脚本内对 3 个数据工具的任意次嵌套调用由宿主直接执行并计数，其参数与结果一律不进 LLM 上下文，只有脚本的 console 输出与 return 值拼成**一条** tool 结果回给模型。

出处：`ai-agent-book/book/chapter5.md:381`（按件数还是按订单统计的口径问题）、`chapter5.md:383`（"代码生成可以产出新工具……也可以表达新约束"的元能力定义）；`pi/packages/codemode/README.md:3`（"Nested tool calls never enter the LLM context; only the script's output and return value do"）。

## 先做什么

- **Node ≥ 23.6**（类型剥离默认开启，`node` 可直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。22.6–23.5 可用 `node --experimental-strip-types main.ts`（其中 22.18+ 类型剥离已默认开启，flag 可省略）；更早版本不支持 `.ts` 直跑。旧版本行为系上游文档口径，本机仅 v26.4.0，未实测旧版。
  - 说明：规格原文写作 `main.mjs`（零依赖单文件）；按 agent-lab 平台约定实现为 `main.ts`（仅用 erasable TS 语法、零依赖、单文件 299 行），运行机制与规格完全一致。
- 本地 OpenAI 兼容 LLM 服务：`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（需支持 tool_calls）。启动方式随部署而定，端口可达即可，demo 无需其他配置。
- 服务不可用（网络失败、429 冷却、402 余额不足等）时 demo 照常运行：自动切换到内置固定分析脚本（codemode）与预置 3 次调用轨迹（naive）的确定性回退，输出中标注 `[fallback]`，退出码仍为 0。
- 无第三方依赖，只用 Node 内置模块（`node:fs` / `node:path` / `node:vm`）与全局 `fetch`。禁止 `npm install`。

## 后做什么

```bash
cd agent-lab/demos/05-codemode
node main.ts                 # 默认双模式：先 codemode 后 naive，最后对比
node main.ts --mode naive    # 只跑 naive 对比模式（3 个数据工具直接暴露给 LLM）
node main.ts --mode codemode # 只跑 codemode 模式（唯一 LLM 工具 run_code）
```

总时长 < 2 分钟；夹具 JSON 每次运行自动重建在 `sandbox/data/`。

## 会得到什么结果

本 demo 验证时本地 LLM 服务处于 429 冷却期随后报 402 余额不足，以下为**实际验证运行的输出**（走规格回退路径，机制管线与统计与 LLM 可用时完全相同）：

1. `[1]` 夹具就绪：`sandbox/data/{orders,returns,products}.json`，A 卖 10 件分 2 单退 1 件、B 卖 6 件 1 单退 2 件、C 卖 8 件 2 单退 0 件。
2. `[2]` codemode 模式：首行 `[fallback: fixed script, no LLM]  原因: LLM HTTP 429/402…`，随后打印固定分析脚本全文（对三个工具各 `await tools.*` 一次后聚合）→ `脚本内工具调用: N=3 次（宿主计数；嵌套调用的参数与结果一律不进 LLM 上下文）` → `进入 LLM 上下文: 5 条消息 / 累计发送 3164 字符（含 tools 定义）/ 可见工具调用 1 次` → 最终回答"退货率最高的商品：商品B（退货率 2/6 ≈ 33.3%）"。LLM 可用时，同一段打印的是模型生成的脚本全文，其余语义不变。
3. `[3]` naive 模式：首行 `[fallback: preset trajectory, no LLM]`，逐轮打印预置轨迹：`第 1 轮 -> get_orders() -> 206 字符全部进入上下文`、`第 2 轮 -> get_returns() -> 115 字符`、`第 3 轮 -> get_products() -> 142 字符` → `9 条消息 / 累计发送 6092 字符 / 可见工具调用 3 次`（206/115/142 是夹具的真实 JSON 体积，LLM 可用时数字相同）。
4. `[4]` 对比行：`codemode: 5 msgs / 3164 chars | naive: 9 msgs / 6092 chars`——codemode 的消息条数（5 vs 9）与累计字符（3164 vs 6092）都明显小于 naive。
5. `[5]` 正确答案行：商品B 2/6≈33.3%（A 1/10=10%、C 0/8=0%），`codemode 回答命中: ✓ | naive 回答命中: ✓ | 两模式答案一致: ✓`。
6. `[6]` node:vm 隔离面探测：`["undefined","undefined","undefined","undefined","object"]`——`process/require/fetch/setTimeout` 不可达，`WebAssembly` 仍可达。
7. 结尾注明 `本次运行 LLM 调用失败，走规格回退路径: …`，打印 `demo 完成`，退出码 0。LLM 服务恢复（余额充值后）重跑，同一管线会展示模型真实生成的脚本与逐轮 tool_calls。

## 观察什么

- **N vs 可见调用数**：脚本内 N 次嵌套调用（本夹具 N=3，换成循环可调任意多次）在 LLM 侧只体现为 1 次 `run_code` 调用 + 1 条 tool 结果消息——这就是 codemode README.md:3 的 "Nested tool calls never enter the LLM context; only the script's output and return value do"。盯 `脚本内工具调用: N=…` 与 `可见工具调用 1 次` 两行。
- **两种模式 C 的增长方式**：naive 每轮都要重发全部历史 + 完整 JSON 工具结果（206/115/142 字符逐一入账），累计字符随轮数线性增长；codemode 只发一次脚本源码 + 一条摘要结果，中间数据只存在于宿主侧。工具越多、结果越大、轮数越多，差距越大——对应书中"上下文经济学"的权衡句。
- **口径变量（chapter5.md:381）**：同一个退货率问题，按件数算 A 是 1/10，按"发生过退货的订单数"算 A 是 1/2。两种算法都能成功运行，只有先确认口径才知道哪个数回答了用户的问题。本 demo 在 TASK 里固定了按件数；把 `main.ts` 里 TASK 的口径限定删掉再跑，可观察模型两种口径都可能选的风险。
- **结构化 return vs 手抄数字**：codemode 模式里计算由脚本内的确定性代码完成，模型只解释 `return` 的结构化结果；naive 模式里模型要看着 JSON 自己算，抄写错误会直接进答案。
- **修复轮**：脚本报错时错误文本作为 tool 结果回传、模型可再修一轮（attempts 打印两段脚本）；naive 模式则是"看见原始数据才能改主意"。

## 学习到了什么

**机制**：run_code 把"N 次工具往返"折叠为"一次代码生成 + 一条结果回填"，上下文成本从 O(调用数 × 结果体积) 降到 O(脚本长度 + 输出摘要)。这正是 chapter5.md:383 说的元能力：代码生成"可以产出新工具"（模型即席写出聚合统计脚本）、"也可以表达新约束"（口径、过滤、断言都由脚本内的代码表达，而不是靠提示词约束）；同一脚本下期数据到来时还能重跑（chapter5.md:381）。

**权衡**：可见性换经济性。中间数据不进上下文，模型失去"看着原始数据逐步修正"的能力，调试只能靠脚本 console 摘要与 return 值；出错修复要重新生成整段脚本。而"按件数还是按订单"这类口径决策发生在脚本之外——必须先与用户确认，再写进脚本（chapter5.md:381 的 1/10 vs 1/2）。

**边界之一：node:vm 不是安全边界（必读）**。`node:vm` 的 `createContext` 只是同一 V8 isolate 内的上下文隔离，脚本与宿主**共享 V8 堆、事件循环和文件系统**；`[6]` 的探测显示 `WebAssembly` 在 node:vm 上下文里仍可达，且 `{ timeout }` 只覆盖同步段、拦不住 await 间隙里的死循环。因此本 demo 只演示**上下文经济学**，绝不能把模型生成的代码放进 node:vm 当作对抗性代码的安全隔离。

**边界之二：Pi 为什么选 QuickJS+WASM（对照）**。`pi/packages/codemode/README.md:362`：每次 `execute()` 起一个 worker 线程，从编译好的 wasm 模块实例化一个全新 QuickJS VM——它是**独立 wasm 实例、带独立线性内存**，仅有的两个 import 是一个 WASI shim（时钟/随机/stdout，worker 直接丢弃）和一个 host-call 入口，脚本无法触达宿主，除非经过 worker 注册的函数。`README.md:56`：VM 内没有 timers、fetch、process、require、modules、WebAssembly；`eval`/`Function` 只能在同一 VM 里生成更多代码。这与 node:vm 的同堆共事件循环形成鲜明对比：工业实现把"模型代码"当不可信代码对待，demo 只把"模型代码"当便宜的执行载体。

**Pi 对照的语义映射**（工业实现 vs 本 demo 的差异）：

- `pi/packages/codemode/README.md:3`（嵌套工具调用不进 LLM 上下文）↔ 本 demo `main.ts` 的 `executeScript()`：`tools.*` 由宿主直接执行并计入 `calls`，只有 `output` + `return` 经 `resultText()` 拼成一条 tool 消息。
- `README.md:47-58`（脚本环境：`code` 是 async 函数体、`tools.<name>` 返回 promise、`text()`/console 追加输出、`return` 可用）↔ `main.ts` 的 `"(async (tools) => {\n" + code + "\n})"` 包装 + console shim；Pi 的 `text()` 在本 demo 中由 `console.log` 承担。
- `README.md:252-262`（`renderDeclarations()` 生成模型可见 TS 声明）↔ `main.ts` 的 `renderDeclarations()` 拼进 `CODEMODE_SYSTEM`。
- `README.md:292-309`（把 sandbox 包装成 AgentTool：description 放声明、execute 跑沙箱、content = output + return JSON）↔ `main.ts` 的 `RUN_CODE_TOOL` + `runCodemode()`。
- `src/runtime/vm.ts:254-296`（VM↔宿主 bridge 只有三类消息：`call`/`output`/`done`）↔ `executeScript()` 的三条通路：`calls` 计数（call）、`output` 数组（output）、`value`/`error`（done）。
- 差异：Pi 有 worker 线程隔离（README.md:362-368）、interrupt 轮询（:366）、`memoryLimitBytes`（:60）、超时/abort（:58-62）、`start()` 确定性重放（:314-324）；demo 是单进程 node:vm、10s 同步超时、无确定性保证。工业实现的重心是"安全边界 + 资源上限 + 可复现"，demo 的重心是"上下文经济学可测量"。
