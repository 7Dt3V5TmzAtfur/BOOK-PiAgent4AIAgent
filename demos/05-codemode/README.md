# 05-codemode —— 受限代码执行器：run_code 单工具

## 30 秒版本

**定理**：脚本内嵌套工具调用不进上下文，只有返回值回给模型。

```mermaid
sequenceDiagram
    participant M as 模型
    participant H as 宿主
    participant V as node:vm 沙箱
    participant T as 数据工具×3
    M->>H: run_code({code})
    H->>V: code 包装为 async 函数体
    V->>T: await tools.get_orders()
    T-->>V: JSON（宿主计数，不进上下文）
    V->>T: get_returns() / get_products()
    T-->>V: JSON（同上）
    V-->>H: console 输出 + return 值
    H-->>M: 拼成一条 tool 结果消息
```

**开始前你需要知道的 3 件事**

- 口径先行：同一退货率按件数与按订单数答案不同，先确认口径再算（chapter5.md :381）。
- 代码是元能力：可产出新工具，也可表达新约束（chapter5.md :383）。
- Pi 的 codemode：嵌套工具调用不进 LLM 上下文，只有输出与返回值进（codemode/README.md:3）。

## 先做什么

- **Node ≥ 23.6**（本 demo 在 v26.4.0 实测）；22.6–23.5 加 `--experimental-strip-types`。规格写 `main.mjs`，按平台约定实现为 `main.ts`，机制一致。
- 本地 LLM `http://127.0.0.1:3065/v1`（OpenAI 兼容、需 tool_calls）；不可用时自动走确定性回退，输出标 `[fallback]`，退出码仍为 0。
- 零依赖（`node:fs`/`node:path`/`node:vm` + fetch），禁止 `npm install`；夹具每次重建在 `sandbox/data/`。

## 后做什么

```bash
cd agent-lab/demos/05-codemode && node main.ts    # 双模式：先 codemode 后 naive，最后对比
node main.ts --mode codemode                      # 只跑 codemode（唯一 LLM 工具 run_code）
node main.ts --mode naive                         # 只跑 naive（3 个数据工具直接暴露）
```

## 会得到什么结果

```text
# 输出要点节选（2026-11-28 验证运行：LLM 处于 429/402，走规格回退路径；「← [x]」为本 README 标注，非 demo 输出）
[1] 夹具就绪 sandbox/data/{orders,returns,products}.json
[2] codemode 模式：[fallback: fixed script, no LLM]
    脚本内工具调用: N=3 次（宿主计数；嵌套调用的参数与结果一律不进 LLM 上下文）      ← [a]
    进入 LLM 上下文: 5 条消息 / 3164 字符 / 可见工具调用 1 次                      ← [b]
    回答：退货率最高 = 商品B（2/6 ≈ 33.3%；A 1/10=10%、C 0/8=0%）
[3] naive 模式：[fallback: preset trajectory]
    3 轮：get_orders 206 字符 / get_returns 115 字符 / get_products 142 字符，全部入上下文  ← [c]
    9 条消息 / 6092 字符 / 可见工具调用 3 次                                      ← [d]
[4] 对比：codemode 5 msgs / 3164 chars | naive 9 msgs / 6092 chars                ← [e]
[5] 命中：codemode ✓ | naive ✓ | 两模式答案一致 ✓                                ← [f]
[6] node:vm 隔离面探测：process/require/fetch/setTimeout 不可达，WebAssembly 仍可达  ← [g]
[7] demo 完成（退出码 0）
```

口径说明（如实保留）：对比数字来自回退运行口径——真跑时 naive 的消息数可能更少（模型可合并调用），机制结论不变；206/115/142 是夹具真实 JSON 体积，两种口径下相同。

## 观察什么

- 看输出 [a][b]：脚本内 3 次嵌套调用在 LLM 侧只是 1 次 run_code + 1 条结果（codemode/README.md:3）。换循环可调任意多次，可见调用数不变。
- 看输出 [c][d]：naive 每轮重发全部历史+完整 JSON，累计字符线性增长；codemode 只发一次脚本+一条摘要。工具越多、结果越大，差距越大。
- 看输出 [e]：5/3164 vs 9/6092 只是本夹具的量级示意。回退口径下 naive 用预置 3 轮轨迹，真跑时消息数可能更少——比较看趋势，不看绝对值。
- 看输出 [f]：A 的 1/10 是按件数口径；按"发生过退货的订单数"算 A 是 1/2，两种都能跑通，必须先确认口径（chapter5.md :381）。
- 看输出 [b][f]：codemode 的计算由脚本内确定性代码完成，模型只解释 return；naive 由模型看 JSON 手算，抄写错误会直接进答案。
- 看输出 [g]：node:vm 只是同一 V8 isolate 内的上下文隔离。WebAssembly 仍可达，timeout 拦不住 await 间隙的死循环——它不是安全边界。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 上下文折叠 | N 次嵌套调用折叠为 1 次脚本+1 条结果 | codemode/README.md:3 同款承诺 | 机制一致；demo 使代价可测量 |
| 脚本环境 | code 包装为 async 函数体+console shim | README.md:47-62：tools.<name> 返回 promise、text() 追加输出、return 可用 | Pi 的 text() 由 console.log 承担 |
| 模型侧声明 | renderDeclarations() 拼进系统提示 | README.md:252-262 同名函数 | 一致 |
| 工具包装 | RUN_CODE_TOOL + runCodemode() | README.md:292-309：声明进 description、execute 跑沙箱 | 一致 |
| 宿主桥 | calls/output/value-error 三条通路 | vm.ts:254-296 三类消息 call/output/done | 一致 |
| 隔离边界 | node:vm 同堆共事件循环 | QuickJS+WASM 独立实例与独立线性内存（README.md:362-368），VM 内无 timers/fetch/process/WebAssembly（:56） | Pi 把模型代码当不可信代码对待 |

边界：demo 只演示上下文经济学。node:vm 不是安全边界（WebAssembly 可达、timeout 不覆盖 await 间隙）；Pi 另有 worker 线程隔离、interrupt 轮询（README.md:366）、memoryLimitBytes（:60）、超时/abort（:58-62）与 start() 确定性重放（README.md:314-324），demo 均无。

出处：书 `chapter5.md` :381（口径）、:383（元能力）；Pi `pi/packages/codemode/README.md:3、:47-62、:56、:58-62、:60、:252-262、:292-309、:314-324、:362-368（:366）`、`pi/packages/codemode/src/runtime/vm.ts:254-296`。
