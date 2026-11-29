# 06-async-compat —— 同步接口兼容：任务句柄、切换点状态响应与五条规则（第 6 章 demo）

## 30 秒版本

**定理**：切换点只为待完成调用补一条状态响应，真实状态记在任务表。

```mermaid
sequenceDiagram
    participant U as 用户与延迟结果
    participant H as Harness 同步兼容层
    participant T as 任务表（权威状态）
    U->>H: t2 用户插入查天气，切换点
    H->>H: rule-4 取消未完成生成，半截调用不入轨迹
    H->>H: rule-3 为待完成 call-1 补一条状态响应（仅一条）
    Note over T: 真实状态只在任务表：task-contacts=running
    U->>H: t3 天气真实结果，rule-2 直接补到原调用
    H->>T: 依赖检查未过 → task-email=waiting，草稿不发
    U->>H: t4/t6 报告与联系人结果按 call_id 归并
```

**开始前你需要知道的 3 件事**

- 铁律：每个工具调用必须先配齐结果；被打断的半截参数不作可执行调用（chapter6.md L292/L297）。
- 状态响应是接口补齐配对的代价，只付一次、只付给真正的待完成调用（chapter6.md L296）。
- 任务句柄把"启动"定义为完整操作：start 即返回任务句柄（chapter6.md L304-308）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（v26.4.0 验证通过）；22.6–23.5 加 `--experimental-strip-types`。单文件 TS、零依赖。
- **默认完全不调 API**：决策由固定脚本分支表驱动。
- `--live` 需要本地 OpenAI 兼容服务（常量在 `main.ts` 顶部）；服务不可达、超时或输出不合 JSON 时逐轮回退脚本分支并标注 `[decision:script-fallback]`，整体仍退出 0。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/06-async-compat
node main.ts          # 默认场景 t0–t6 全自动，约 0.3s
node main.ts --live   # LLM 扮演每轮决策（约 30–90s），失败逐轮回退
```

- 无其他场景开关；纯 stdout，不写文件。

## 会得到什么结果

```text
# 输出要点节选（有省略；「← [x]」为本 README 标注，非 demo 输出）
[2] 逐 tick 轨迹（t0–t6，行带 [rule-1]…[rule-5] 前缀）
    [rule-4] t2 切换点（用户插入查天气）：取消未完成生成 task-gen-t2
             半截 tool_call draft_email 不作为可执行调用（不写入轨迹）     ← [a]
    [rule-3] t2 待完成调用 [call-1(task-contacts)] → 补一条且仅一条状态响应
             {"type":"status_response","task_id":"task-contacts","status":"running",…} ← [b]
    t3 天气真实结果直接补到原调用（rule-2）；依赖检查未通过
       → 邮件草稿不发送，任务表标记 task-email=waiting                    ← [c]
    t4/t6 延迟结果以事件形式到达，携带 call_id + task_id                    ← [d]
[3] 任务表（节选）
    task-email     status=completed  历史: t0:waiting → t6:completed
    task-contacts  call_id=call-1    status=completed  t0:running → t6:completed
    task-gen-t2    call_id=-         status=cancelled  t2:running → t2:cancelled  ← [e]
[4] 最终回复与邮件草稿（收件人 li.mei@customer-a.example，注明未自动发送）
[5] 轨迹配对索引 12 条：call-1 的调用(#1)、状态响应(#3)、事件归并(#10)      ← [f]
[6] 自检 6 项全 ✓
[7] 末尾对照：接口支持原生异步时 rule-3 的状态响应不再需要                  ← [g]

# --live 分支
每轮决策行带 [decision:live-llm] 或 [decision:script-fallback] 标签         ← [h]
```

默认输出由脚本分支表驱动、重跑一致；`--live` 标签随本地服务表现而变。

## 观察什么

- 看输出 [b][f]：call-1 先得状态响应、真实结果 t6 才以事件归并，call_id 串起 #1→#3→#10；call-3 无状态响应、直接补真实结果——两条归还路径并存（chapter6.md L296/L300）。
- 看输出 [a][e]：半截参数不作可执行调用，task-gen-t2 在任务表记 cancelled；已完成消息与工具状态保留后重新提交，切换不等于重置（chapter6.md L292/L297）。
- 看输出 [c]：状态响应只说明执行进度；依赖数据的步骤必须等真实结果才产出草稿（chapter6.md L302）。
- 看输出 [b][d]：切换点不给 call-2 补状态响应——它启动即完整操作并已返回 {task_id, status=running}；挂起状态放任务表而非轨迹，防轨迹充满"未完成"（chapter6.md L304-308）。
- 看输出 [d]：e3 在 t4 提交但无决策轮消费，与 e4 合并为轮 3 批次、回复逐项确认两个事件（chapter6.md L298/L312-321）。
- 看输出 [g]：原生异步（async:true + 回合中途引导）下 rule-3 消失——兼容层只服务旧接口（chapter6.md L343/L345/L349）。
- 看输出 [h]：模型越界时回退标签保护演示确定性，同一时间线可对比模型措辞与脚本措辞。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 运行中新输入 | rule-5 进队列、周期末统一提交并记录已处理集合 | activeRun 期间拒绝新 prompt，提示改用 steer/followUp（agent.ts:379-390） | 同一原则：安全点前运行中输入只能排队 |
| 未完成调用 | 任务表记 running，轨迹只补一条状态响应 | 工具调用是独立持久任务，execute() 前先提交意图（durable/README.md:336） | 死在 execute 中得 interrupted，声明 replay-safe 才重跑 |
| 一致性责任 | 轨迹/任务表由脚本保证 | durable 先提交后展示、崩溃后从存储续跑（durable/README.md:5） | demo 用固定 tick 表，pi 把一致性下沉到存储层 |
| 原生异步 | [7] 文字对照：rule-3 随之消失 | pi CLI 本体是同步阻塞对话，事件驱动持久 harness 在独立的 durable 包 | 有原生协议优先原生，兼容层只服务旧接口 |

边界：demo 是确定性逐 tick 模拟，无真实子进程与持久层；rule-3 前提是接口允许此类结果载荷（chapter6.md L296）；`waiting` 是规格场景的依赖标记，`failed` 支持但本场景不触发；task-gen-t2 为演示模拟的固定内容。

出处：书 `ai-agent-book/book/chapter6.md` §不支持原生异步时的兼容方案 L286-334（铁律 L292、五条规则 L294-298、走查 L300、依赖检查 L302、任务句柄 L304-308、批量事件 L312-321、任务编号 L323）、原生异步对照 L343/L345/L349；Pi `pi/packages/agent/src/agent.ts:379-390`、`pi/packages/durable/README.md:5、:336`。
