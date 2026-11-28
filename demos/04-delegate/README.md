# 04-delegate

协作工具的委托契约与生命周期：最小上下文触发 need_info、结构化返回约定、task_id 贯穿状态查询与 HITL 超时。

## 目标是什么

验证书中「协作工具」机制：委托时要说明做什么并约定交回什么——子 Agent 按提示词四要素（角色与目标/信息来源/任务边界/输出约定）工作，缺必填事实时返回内层 `need_info` 而外层仍是 `completed`；主 Agent 用 spawn/send_message/get_status/cancel/list_agents 原语管理子 Agent 生命周期，`task_id` 贯穿创建、消息、结果、取消；HITL 请求带有效期，超时回执 `{approved:false, timeout:true}`，过期后重复答复只返回当前状态。

出处：`ai-agent-book/book/chapter4.md` L459-504 —— 委托契约与"日期、对应原句、所在附件"式返回结构 L461-465、子 Agent 提示词四要素 L471-476、五类协作原语与 task_id 关联 L480-484、HITL 请求要素与有效期/超时 L486-490、实验 4-5 退款规则与双层状态/task_id/request_id 实跑回执 L494-504。

## 先做什么

- **Node ≥ 23.6**（类型剥离自 v23.6.0 / v22.18.0 起默认启用，`node main.ts` 可直接运行；v22.6–23.5 其余版本需加 `node --experimental-strip-types main.ts`；v22.0–22.5 及更早版本无类型剥离支持，需先手工去除类型注解转成 `.mjs`。本 demo 在 **Node v26.4.0** 实测通过，旧版本行为本机无法实测，版本界线依据 Node 官方文档 nodejs.org/api/typescript.html）。
- 无需本地 LLM 服务（确定性裁判代替子 Agent，不发起任何网络请求），无需网络
- 无需安装任何依赖（纯内存、只用 JS 内置能力）

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/04-delegate
node main.ts
```

无可选参数：内置剧本三幕 + 台账全自动顺序执行，实测约 1.1 秒（远小于 2 分钟）。所有状态在内存中，不写任何文件。唯一的运行期变量是幕 2 的购买日期（固定取"运行当日 −3 天"，如同日重跑则输出逐字节一致，已用 `diff` 验证两次运行）。

## 会得到什么结果

真实运行输出要点（`node main.ts` 实测摘录）：

- `[1] 环境检查 + list_agents`：开场注册表只有 `main-0`（职责=分配任务与整合结果），并标注"尚无子 Agent 注册"。
- `[2] 幕 1 最小上下文委托`：`spawn_subagent` 只传 `{rule}`，先打印子 Agent 提示词四要素，再给同步回执——外层 `"status": "completed"`，内层 `"status": "need_info"`、`"missing": ["purchase_date", "amount"]`、`conclusion: null`，并点出"外层 completed ≠ 任务成功（L500）"。
- `[3] 幕 1 续`：`send_message_to_subagent("商品未使用")` 接收成功但 `key=unused` 不在必填清单；`get_subagent_status` 复查仍是 `need_info`、missing 不变；判定行"补充无关事实救不了缺失的必填事实"。
- `[4] 幕 1 续`：`cancel_subagent` → `"ok": false, "status": "completed"`，取消未生效并按当前状态回话（L439 取消语义）。
- `[5] 幕 2 完整上下文委托`：传 `rule + purchase_date + amount(80)` → 内层 `"conclusion": "approved"`，evidence 三条逐条带 `{fact, source}`（来源分别为 `[FROM_USER]` 购买记录/金额与 `[FROM_MAIN_AGENT]` 店规），`unresolved: []`。
- `[6] 幕 3 HITL`：`request_admin_input(question, ttl=1000ms)` 等满 1 秒无人应答 → `"approved": false, "timeout": true, "state": "expired"`。
- `[7] 幕 3 续`：迟到管理员用同一 `request_id` 答复"批准" → `"accepted": false, "status": "该请求已过期"`，未执行新决策，提示"需要重新决策时创建新请求"。
- `[8] task 台账`：task-1/task-2 各自的 `created → running → completed` 时间线（含消息事件与取消未生效事件）、消息记录、外层/内层终态；HITL 请求登记（req-1 终态 expired、决策=无）；终态 list_agents 列出 sub-1/sub-2 的职责、可用状态与任务归属。
- 结尾打印 `demo 完成`。

## 观察什么

- **双层状态是本 demo 的分岔点**（L500）：外层 `completed` 只说明"子 Agent 已答复"，任务成败要看内层 `need_info/completed`。只盯外层会把幕 1 误判为成功——这也是状态查询原语存在的理由。
- **missing 列表驱动补信息**（实验 4-5 L500）：幕 1 补"商品未使用"前后 missing 始终为 `["purchase_date","amount"]`——补充是否有效由它是否命中必填事实清单决定，而不是由消息是否送达决定。
- **输出约定给证据标来源**（L465/L476）：幕 2 的 `{conclusion, evidence:[{fact, source}], unresolved:[]}` 中每条证据都带 `[FROM_USER]/[FROM_MAIN_AGENT]` 标签；对照书中邮件案例——只有"日期+原句+所在附件"式返回，主 Agent 才能区分两条互相矛盾的日期。
- **task_id / subagent_id 双标识**（L502）：spawn 同时分配两个 ID；追加消息、查询状态、请求取消用 `subagent_id`，台账按 `task_id` 汇总——对比项是幕 3 的 HITL 用的是第三种标识 `request_id`。
- **取消返回当前状态**（L439/L484）：对已完成的子 Agent 请求取消，回执不是报错也不是假装取消，而是 `"ok": false, "status": "completed"`——让主 Agent 区分"停止等待/已经终止/外部操作已完成"。
- **HITL 的有效期语义**（L490/L502）：超时回执 `{approved:false, timeout:true}` 只能支持"报告尚未取得批准"，不能当"拒绝"用；过期后重复答复拿到的是当前状态（"该请求已过期"）而非执行新决策——重新决策必须新建请求。
- **对比项**：幕 1 vs 幕 2 调用同一个确定性裁判，唯一差别是上下文完整度（3 项必填事实 vs 只给 1 项），结论一边 `need_info` 一边 `approved`；重跑输出逐字节一致（无模型随机性）。

## 学习到了什么

**机制**：委托契约 = 委托时说明做什么（task + 上下文）+ 约定交回什么（输出约定）。子 Agent 的提示词四要素（L471-476）把契约固化：必填事实清单写在"任务边界"里，缺料时返回 `{status:"need_info", missing:[...]}` 而不是猜测；"输出约定"规定 `{conclusion, evidence, unresolved}` JSON，让主 Agent 能机器化接住结果。生命周期由原语集管理（L480-484）：spawn 分配 `task_id/subagent_id`，消息与取消按 `subagent_id` 寻址，`get_subagent_status` 沿标识取回全部状态记录，`list_agents` 回答"谁在、干什么、归哪个任务"。HITL 是另一条契约线：请求集中呈现待决问题/可选行动/后果（L488），有效期到点后进入 expired，此后重复答复只返回当前状态（L490）。

**权衡**：最小上下文省了传参却逼出多一轮 `need_info → send_message` 往返，而补的内容不对（无关事实）时往返白费——上下文一次给全（幕 2）是最省的路径，但书中同时提醒"减少把所有规则与中间材料放在同一上下文中造成的干扰"（L469）：给的是**必要事实**，不是全部材料。外层状态对调用方友好（同步等待有回执），内层状态才承载语义；取消语义按当前阶段回话而非报成功/失败（L439）；HITL 超时的保守处理是"报告未批准"而不是"视为拒绝"（L502）。

**边界**：demo 的"子 Agent"是确定性规则函数，没有独立上下文、真实并发与模型不确定性；L463 的资源分配面（独立工作区、CPU 配额）与异步/流式调用方式（L482）未模拟——台账里的时间线是逻辑序号而非真实调度；取消一个"运行中"任务在 demo 里只会改状态记录，因为裁判是同步瞬间完成的。

**Pi 对照**：pi 把这套契约落在工具定义类型上——`pi/packages/agent/src/types.ts:478-511` 的 `AgentTool`。① 结构化返回约定（L476）在 pi 里是 `outputSchema?: object`（types.ts:490，注释「JSON Schema of `structuredContent` in successful results」）：工业实现用 JSON Schema 约束回执、运行时可校验，demo 用手写 TS 类型 + JSON.stringify，靠约定而非校验保证形状。② task_id 贯穿（L484）对应 pi 的 `execute(toolCallId, params, signal, onUpdate)`（types.ts:495-500）：每次调用由运行时分配 `toolCallId` 并可被上游关联；demo 的 task_id/subagent_id 由自己的注册表手工维护。③ `signal?: AbortSignal`（types.ts:498）是真实取消通道——cancel 能打断运行中的 execute，对应 L484"取消后如何处理已经发生的外部操作"；demo 的 cancel 只对状态记录起作用（同步裁判没有可打断的执行体）。④ `onUpdate`（types.ts:499）对应"流式协作持续返回增量消息"（L482），demo 只有同步一次性回执；`replay` 策略（types.ts:501-502）则把"取消/超时后外部效果如何处置"声明在工具上。
