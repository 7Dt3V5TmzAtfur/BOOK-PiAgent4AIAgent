# 06-async-compat —— 同步接口兼容：任务句柄、切换点状态响应与五条规则

## 目标是什么

验证书中"不支持原生异步时的兼容方案"：当模型接口只接受同步消息格式（每个工具调用必须先配齐结果）时，Harness 如何用五条规则把后台任务状态翻译成接口接受的消息序列——尽量保留调用与真实结果的配对，只在中途切换任务时补入状态响应。
出处：`ai-agent-book/book/chapter6.md` §不支持原生异步时的兼容方案 L286-334（铁律 L292、五条规则 L294-298、联系人/天气走查 L300、任务状态与依赖检查 L302、任务句柄 L304-308、任务编号 L323）；对照 §模型原生异步 L343/L345/L349。

## 先做什么

- Node ≥ 23.6（类型剥离默认开启；本 demo 在 Node v26.4.0 验证通过）。22.6–23.5 需加 `--experimental-strip-types`。单文件 TypeScript（agent-lab 统一约定；规格 mechanism 字段所写"单文件 Python"以 lab 约定为准），无第三方依赖，无需 npm install。
- 默认运行**完全不调 API**：决策由固定脚本分支表驱动。
- `--live` 模式需要本地 OpenAI 兼容服务（常量在 `main.ts` 顶部：`BASE_URL`/`API_KEY`/`MODEL`）。服务不可达、超时或模型输出不合 JSON 时逐轮回退脚本分支并标注 `[decision:script-fallback]`，整体仍退出 0。

## 后做什么

```bash
cd agent-lab/demos/06-async-compat
node main.ts            # 默认场景：t0–t6 全自动跑完，约 0.3s
node main.ts --live     # 用 LLM 扮演每轮决策（约 30–90s，取决于本地服务），失败逐轮回退
```

无可选参数之外的场景开关；输出为纯 stdout，不写任何文件。

## 会得到什么结果

一次真实运行（`node main.ts`）的输出要点：

- `[1]` 场景声明：同步接口要求调用先配齐结果（chapter6.md:288）、铁律与五条规则出处（L292/L294-298）。
- `[2]` 逐 tick（t0–t6）轨迹追加行，每行带 `[rule-1]`…`[rule-5]` 前缀。关键片段：
  - t2 切换点（用户插入"等一下，先查明天的天气"）：
    ```
    [rule-4] t2 整理中断后的消息（chapter6.md:297）: 取消未完成生成 task-gen-t2；半截 tool_call draft_email args='{"to": "客' 不作为可执行调用（不写入轨迹）；…
    [rule-3] t2 状态响应插入点（chapter6.md:296）: 待完成调用 [call-1(task-contacts)] → 补一条且仅一条状态响应，随后追加用户事件
    [rule-3] t2 trajectory[3] += tool (call_id=call-1 task_id=task-contacts): 状态响应(非最终结果): {"type":"status_response","task_id":"task-contacts","status":"running","message":"任务仍在后台运行，结果尚未产生"}
    ```
  - t3 天气真实结果直接补到原调用（rule-2），依赖检查未通过 → `邮件草稿不发送，任务表标记 task-email=waiting`；
  - t4/t6 延迟结果以事件形式到达，携带 `call_id` + `task_id`（e3=报告、e4=联系人）。
- `[3]` 最终任务表（5 行，含四状态机 + waiting 依赖标记）：
  ```
  task-email     kind=draft_email     call_id=-       status=completed  历史: t0:waiting → t6:completed
  task-contacts  kind=contact_search  call_id=call-1  status=completed  历史: t0:running → t6:completed
  task-report    kind=sales_report    call_id=call-2  status=completed  历史: t0:running → t4:completed
  task-gen-t2    kind=generation      call_id=-       status=cancelled  历史: t2:running → t2:cancelled
  task-weather   kind=get_weather     call_id=call-3  status=completed  历史: t2:running → t3:completed
  ```
- `[4]` 最终回复与邮件草稿（t3 天气回复全文 + t6 轮3 逐项确认两事件后产出的草稿，收件人 `li.mei@customer-a.example`，注明未自动发送）。
- `[5]` 轨迹配对索引 12 条：call-1 的完整调用（#1）、状态响应（#3）、事件归并（#10）三点可见。
- `[6]` 自检清单 6 项全 ✓（对应规格 observable），加规则命中计数与已处理事件集合 `e1@t0, e2@t2, e3@t6, e4@t6`。
- `[7]` 末尾一行对照：接口支持原生异步（chapter6.md:343/345）时 rule-3 的状态响应不再需要。
- `--live`：每轮决策行带 `[decision:live-llm]` 或 `[decision:script-fallback]` 标签（本地服务可达时轮 1/轮 2·续常见 live；动作越界或超时轮回退脚本）。

## 观察什么

- **铁律的权衡（chapter6.md:292）**：状态响应恰 1 条（`statusResponded.size=1`）——书中警告"过早为每次调用填写'仍在运行'，会使轨迹充满未完成状态"。对照：call-2（start_report）调用本身已用真实句柄完成，切换点**不给它**补状态响应；挂起的真实状态放在任务表而非轨迹里。
- **配对关系保持（chapter6.md:300）**：对比轨迹 #3 与 #10——call-1 先得到状态响应（非最终结果），真实结果在 t6 改以适配器事件形式进入并携带同一 `call_id`/`task_id`；而从未获状态响应的 call-3（#7）直接补真实工具结果。两种"结果归还路径"在同一轨迹里并存。
- **依赖检查（chapter6.md:302）**：t3 回复了天气但 `task-email` 依赖检查未通过 → waiting，草稿不发；t6 依赖满足才产出。状态响应只说明执行进度，依赖数据的步骤必须等真实结果。
- **任务句柄设计（chapter6.md:304-308、任务编号 :323）**：`start_report` 启动即完整操作、立即返回 `{task_id, status:'running'}`；t2 `query_task` 读到 running、t4 结果事件按同一 `task_id` 归并——启动、进度查询、结果事件由同一编号串联。
- **批量事件（chapter6.md:298、:312-321）**：e3 在 t4 提交但无决策轮消费，与 t6 的 e4 合并为轮 3 的待处理批次，回复逐项确认两个事件；已处理集合记录在案。
- **原生异步对照（chapter6.md:343/345/349）**：读 `[7]` 的文字对照——`async:true` + 回合中途引导下 rule-3 消失，兼容层只服务于旧接口。
- **`--live` 对比**：同一时间线下观察模型措辞与脚本措辞差异，以及模型选择越界（如轮 1 拒调工具想直接写邮件）时回退标签如何保护演示确定性。

## 学习到了什么

- **机制**：同步兼容层的本质是"把后台状态翻译成接口接受的消息序列"——rule-1 完整调用入轨迹保 `call_id`，rule-2 真实结果带任务标识与执行状态，rule-3 只在切换点为待完成调用补一条状态响应（载荷含 `task_id`，连接后续完成通知），rule-4 取消未完成生成、半截参数不作为可执行调用，rule-5 常规事件进队列、周期结束统一提交并记录已处理集合。任务句柄工具把"启动"定义为完整操作，让模型能区分"已启动"与"已完成"。
- **权衡**：状态响应是"接口补齐配对"的代价，只付一次、只付给真正的待完成调用；真实状态的权威记录在任务管理器（running/completed/cancelled/failed），轨迹里的状态响应只是快照。切换不等于重置：rule-4 保留已完成消息与工具状态再提交新请求。
- **边界**：本 demo 是确定性逐 tick 模拟（无真实子进程、无持久层）；rule-3 的前提是"接口允许此类结果载荷"（chapter6.md:296）；`waiting` 是规格场景的依赖标记（书文为"running、completed、cancelled、failed **等**状态"）；`failed` 状态在状态机中支持但本脚本场景不触发；rule-4 的被打断生成（task-gen-t2）是为演示而模拟的固定内容。
- **Pi 对照**：`pi/packages/agent/src/agent.ts:379-390`——真实 harness 在 `activeRun` 期间直接拒绝新 `prompt()`（"Use steer() or followUp() to queue messages"），对应 rule-5 的工业形态：运行中新消息只能进队列、在安全点提交，而不是塞进当前轨迹。`pi/packages/durable/README.md:336`——每次工具调用是独立的持久任务，`execute()` 前先提交意图，进程中途死掉得 `interrupted` 错误结果（replay-safe 才重跑），对应 rule-2"记录真实完成 + 任务管理器保存未完成状态"的工业形态。`pi/packages/durable/README.md:5`——durable harness"先提交后展示、崩溃后从存储续跑"，把 demo 里轨迹/任务表的一致性责任变成了存储层约束。差异：Pi 面向真实异步事件循环、流式与崩溃恢复；demo 用固定 tick 表驱动，牺牲通用性换取机制可读性。
