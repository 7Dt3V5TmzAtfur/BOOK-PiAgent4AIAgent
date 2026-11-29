# 04-delegate —— 协作工具的委托契约与生命周期

## 30 秒版本

**定理**：委托要说做什么、约定交什么；缺料回 need_info 不猜。

```mermaid
stateDiagram-v2
    [*] --> RUN: spawn 分配 task_id/subagent_id
    state "running 运行中" as RUN
    RUN --> NI: 缺必填事实
    state "need_info 等补充" as NI
    NI --> RUN: send_message 补齐必填项
    NI --> NI: 补无关事实，missing 不变
    RUN --> DONE: 返回 conclusion + evidence
    state "completed 已答复（外层）" as DONE
    DONE --> [*]: cancel 回 ok:false 与当前状态
    [*] --> HITL: request_admin_input 带有效期
    state "HITL 等待审批" as HITL
    HITL --> EXP: ttl 到点无人应答
    state "expired 已过期" as EXP
    EXP --> EXP: 迟到答复只回当前状态
    EXP --> [*]: 重新决策需新建请求
```

**开始前你需要知道的 3 件事**

- 委托契约两半：说明做什么 + 约定交回什么（chapter4.md L461-465）。
- 子 Agent 提示词四要素：角色与目标/信息来源/任务边界/输出约定（chapter4.md L471-476）。
- 协作原语五类以 task_id 关联；HITL 请求带有效期（chapter4.md L480-490）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；v26.4.0 实测通过）；22.6–23.5 加 `--experimental-strip-types`，更早版本需手工去类型转 `.mjs`。
- 无需 LLM、无需网络、零依赖：确定性裁判代替子 Agent，纯内存、不写任何文件。

## 后做什么

```bash
cd agent-lab/demos/04-delegate && node main.ts    # 三幕+台账，约 1.1 秒，退出码 0
```

- 无可选参数；唯一变量是幕 2 的购买日期（固定取运行当日 −3 天），同日重跑输出逐字节一致。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[1] 开场注册表：只有 main-0（职责=分配任务与整合结果），尚无子 Agent
[2] 幕 1 最小上下文委托：spawn_subagent 只传 {rule}｜先打印提示词四要素
    外层 "status":"completed"，内层 "status":"need_info"                      ← [a]
    "missing":["purchase_date","amount"]，conclusion:null
[3] 幕 1 续：send_message("商品未使用") 送达，但 key=unused 不在必填清单
    get_status 复查仍 need_info、missing 不变                                ← [b]
[4] 幕 1 续：cancel_subagent → "ok":false,"status":"completed"，按当前状态回话 ← [c]
[5] 幕 2 完整上下文委托：rule + purchase_date + amount(80)
    内层 "conclusion":"approved"；evidence 三条各带 {fact, source}
    （[FROM_USER] 购买记录/金额，[FROM_MAIN_AGENT] 店规），unresolved:[]        ← [d]
[6] 幕 3 HITL：request_admin_input(ttl=1000ms) 等满 1 秒无人应答
    → "approved":false,"timeout":true,"state":"expired"                      ← [e]
[7] 幕 3 续：迟到管理员用同一 request_id 答复「批准」
    → "accepted":false,"status":"该请求已过期"，未执行新决策                   ← [f]
[8] task 台账：task-1/task-2 时间线 + 消息与取消未生效事件；HITL 登记（req-1 终态 expired）
    终态 list_agents 列出 sub-1/sub-2 职责与任务归属                          ← [g]
```

同日重跑输出逐字节一致（唯一变量为幕 2 日期），无模型随机性。

## 观察什么

- 看输出 [a]：外层 completed 只说明「子 Agent 已答复」，任务成败看内层 need_info/completed（chapter4.md L500）——只盯外层会把幕 1 误判为成功。
- 看输出 [b]：补充是否有效由是否命中必填事实清单决定，不由消息是否送达决定（chapter4.md L500）——补「商品未使用」前后 missing 始终为 ["purchase_date","amount"]。
- 看输出 [c]：对已完成子 Agent 请求取消，回执不是报错也不假装取消，而是当前状态（chapter4.md L439/L484）——对应「停止等待/已经终止/外部操作已完成」三态。
- 看输出 [d]：每条证据带 [FROM_USER]/[FROM_MAIN_AGENT] 来源标签（chapter4.md L465/L476）——只有「日期+原句+所在附件」式返回，主 Agent 才能区分互相矛盾的日期。
- 看输出 [e][f]：超时回执 {approved:false, timeout:true} 只支持「报告尚未取得批准」，不能当拒绝用；过期后重复答复返回当前状态，重新决策须新建请求（chapter4.md L490/L502）。
- 看输出 [g]：spawn 同时分配双标识——消息/状态/取消按 subagent_id 寻址，台账按 task_id 汇总；幕 3 HITL 用第三种标识 request_id（chapter4.md L502）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 结构化返回 | 手写 TS 类型 + 约定形状 | outputSchema 用 JSON Schema 约束 structuredContent（types.ts:490） | 运行时可校验，不靠约定保形状 |
| 标识分配 | 注册表手工维护双 ID | execute(toolCallId,…) 由运行时分配调用标识（types.ts:495-500） | 每次调用天然可被上游关联 |
| 取消通道 | cancel 只改状态记录（同步裁判） | signal?: AbortSignal 打断运行中 execute（types.ts:498） | 真实取消要能打断执行体 |
| 增量回报 | 同步一次性回执 | onUpdate 持续返回增量消息（types.ts:499） | 长任务不必等最终结果（chapter4.md L482） |
| 超时处置 | expired 后只回当前状态 | replay 策略声明外部效果处置（types.ts:501-502） | 「取消/超时后外部效果怎么办」在 Pi 是工具声明 |

边界：demo 的子 Agent 是确定性规则函数——无独立上下文、真实并发与模型不确定性；资源分配面（chapter4.md L463）与异步/流式调用未模拟；台账时间线是逻辑序号而非真实调度。

出处：书 `chapter4.md` L459-504（L461-465 返回结构、L471-476 四要素、L480-484 原语与 task_id、L486-490 HITL 要素与有效期、L494-504 实验 4-5）、L439、L500、L502；Pi `pi/packages/agent/src/types.ts:478-511`（outputSchema :490、execute :495-500、signal :498、onUpdate :499、replay :501-502）。
