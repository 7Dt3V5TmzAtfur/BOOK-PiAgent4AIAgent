# 08-task-verify — 任务模板→合成实例→任务/轨迹双验证→隔离过滤出训练数据

## 目标是什么

验证书中"生产案例→任务模板→合成实例→**多条候选轨迹**→**任务与轨迹验证**→训练数据"管线的完整后四段：由任务模板 + 固定替换表合成 3 个实例（可换字段全不同、必留关系原样保留），逐实例做**任务验证**（条件充分/目标可完成/参考结果正确）与**轨迹验证**（结束状态/调用顺序/业务约束），PASS 轨迹写 `train.jsonl`、FAIL 写 `rejected.jsonl`，最后对训练样本做隔离与去重检查。
出处：`ai-agent-book/book/chapter8.md` L370（哪些信息可换、哪些关系必须保留；"把实例放进可重置环境运行，才能知道新题是否真的保留了原来的难点"）、L372（两类验证分工）、L322（围绕关键条件构造变化）、L378（训练/评估隔离与去重，参考答案留在验证侧）。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过，无构建步骤）。22.6–23.5 需加 `node --experimental-strip-types main.ts`（本机仅装 v26.4.0，旧版行为未实测）；更早版本不支持。
- **无需本地 LLM 服务**（本 demo 零网络、零随机、零时间依赖——entry 时间戳全部固定；规格 needsLLM=false）。
- 无外部夹具：任务模板、替换表、6 条候选轨迹全部在 `main.ts` 内以常量构造。

## 后做什么

```bash
cd agent-lab/demos/08-task-verify
node main.ts
```

无参数。运行后在 demo 目录写出 `train.jsonl` 与 `rejected.jsonl`（覆盖旧文件）。

## 会得到什么结果

真实运行输出（exit 0；两次运行输出逐字节一致）要点：

- `[1]` 3 个实例：`task-1: user=U-9001 | A-1001(已签收,不可退,实付=39.9) / A-1002(已发货未签收,可退,实付=59.0) | constraints 4 条原样保留`，task-2/task-3 换成 U-9002/B-2001/B-2002(128.5) 与 U-9003/C-3001/C-3002(7.25)；必留字段原样、hard_relation 仅末位不同、可替换字段（user_id/订单号/实付金额）逐实例全不同的断言全部 PASS；
- `[2]` `task#1 PASS refundable=A-1002 amount=59.0`、`task#2 PASS refundable=B-2002 amount=128.5`、`task#3 PASS refundable=C-3002 amount=7.25`；
- `[3]` 6 条候选轨迹（甲=标准序列 `identify_user → get_order(可退单) → refund(可退单,实付)`；乙按实例轮换违规：跳过 identify_user / 金额改为实付+10 / 退不可退的已签收订单）；
- `[4]` `traj#1-甲 PASS`、`traj#1-乙 FAIL(缺身份核验)`、`traj#2-甲 PASS`、`traj#2-乙 FAIL(金额不符)`、`traj#3-甲 PASS`、`traj#3-乙 FAIL(退错订单)`；`wrote train.jsonl (3 行) / rejected.jsonl (3 行)`；
- `[5]` `去重检查: 3 个训练样本两两输入互不相同: PASS`；`隔离检查: 输入部分（system+user）不含参考金额/订单状态词/约束清单: PASS`；`rejected.jsonl 违规类型: task-1=缺身份核验, task-2=金额不符, task-3=退错订单`；
- 结尾 `train=3 rejected=3`、`demo 完成`。

`train.jsonl` 每行恰 `{"task_id","messages"}`（9 条消息：`system → user → assistant(tool_calls) → tool` ×3 `→ assistant`），`rejected.jsonl` 每行恰 `{"task_id","violations"}`。

## 观察什么

- **两类验证的分工（L372）**：任务验证只回答"这道题能不能做"（恰有一单可退 → 合规序列必然可构造，参考结果由实例状态推出），轨迹验证才逐条核"这条做法对不对"。最好的观察点是 `traj#1-乙`：退款在环境里**真的执行成功了**、金额正确、结束状态达标——单看 (a) 结束状态会误判为合格，是 (b) 调用顺序检查（identify_user 先于 refund）把它拦下。反例是 `traj#2-乙`/`traj#3-乙`：环境直接拒绝 refund，(a) 不达标，违规项归因为金额不符/退错订单。三条 FAIL 恰好对应书中三类约束的三个不同落点。
- **可换与必留的边界（L370/L322）**：user_id/订单号/实付金额逐实例全不同，但 hard_relation（仅末位不同的一对订单号）与 4 条 constraints 原样保留——换了表皮没换难点。动手：把替换表某行的 `paid` 改成与另一行相同再跑，程序在 `[1]` 以退出码 1 拒绝（`[fail] 存在未替换的可替换字段…`，已实测）。
- **验证器元数据的位置（L378）**：参考金额、约束清单、违规标签全部留在验证侧；`train.jsonl` 输入部分（system+user）经 includes() 泄漏检查不含 `fmt(paid)`/状态词/约束句。动手：把"已发货未签收"抄进 user 消息再跑，隔离检查 FAIL、退出码 1（已实测：`[fail] 训练样本输入侧泄漏验证器元数据`）。get_order 的 toolResult 里出现金额与状态不算泄漏——那是环境反馈，不是任务输入。
- **验证器不信任轨迹自述**：6 条候选轨迹各自放到**重置后的环境副本**里重新模拟执行（refund 仅当目标单 refundable、未退款且金额=实付时置 refunded），轨迹自带的 toolResult 只用来与模拟结果对账，不一致即验证器 bug 直接 fail。"结束状态不达标却无违规项可归因"也按验证器自身 bug 处理——失败必须可解释。
- **去重口径（L378）**：两两比较的是 `messages` 全量输入（"同分布评估可以隔离具体实例"）；task_id 不同不算去重证据，输入重复才是要防的。

## 学习到了什么

- **机制**：L372 的完整流程在 demo 里按 `[1]→[5]` 逐段落地。任务验证三类断言（条件充分/目标可完成/参考结果正确）对应 `validateTask`（`main.ts:95` 起）；轨迹验证三类断言（结束状态/调用顺序/业务约束）对应 `simulate` 的 (a)(b)(c)（`main.ts:224` 起：refund 仅在 refundable+未退款+金额相等时置 refunded=结束状态；names 里 identify_user 下标先于 refund=调用顺序；金额相等与无重复退款在模拟分支里拒绝）。参考结果由实例状态推出而非抄模板，落实 L370"把实例放进可重置环境运行，才能知道新题是否真的保留了原来的难点"。
- **权衡**：被拒轨迹不是垃圾——`rejected.jsonl` 带违规标签保留下来，对应书中 L376"失败记录还可用于构造偏好对、发现覆盖缺口和生成恢复任务"，可直接改造成 DPO 的 rejected 侧或恢复任务；demo 只标注不改造（边界）。出口两道闸（L378）：去重防"重复数千次同一种问法，会反复强化相同模式"（L322），隔离防"参考答案、隐藏测试和仅供评分使用的信息"混进输入（L378）。
- **Pi 对照**：候选轨迹的存放形态对齐 pi 会话文件——`SessionEntryBase{id,parentId,timestamp}` 与 `SessionMessageEntry{type:"message",message}`（`pi/packages/coding-agent/src/core/session-manager.ts:57-67`，规格 43-67 区段内的 entry 定义；demo 链不含 session 头，08-sft-export 已演示头行）；`buildSessionPath` 从叶子（默认最后一条 entry）沿 `parentId` 回溯后 `reverse`（`session-manager.ts:390-416`），demo 的同名函数逐行复刻。差异：① pi 回溯服务"活跃分支重建"，叶子可指定、可落在兄弟分支（分叉用法见 08-sft-export），demo 候选轨迹是线性链，回溯退化为恒等，`path.length===entries.length` 断言就是防"链被改成树"的守卫；② pi 的上下文投影（`sessionEntryToContextMessages`，`session-manager.ts:439-466`）把 message、custom_message、branch_summary、compaction 四类 entry 转成上下文消息，其余类型返回空；demo 链里全为 message entry，映射逻辑与 08-sft-export `main.ts:112-143` 相同（toolCall→`tool_calls`、toolResult→`role:"tool"`+`tool_call_id`），两个 demo 的产出可拼进同一个 SFT 数据集。
- **与工业实现的差异**：① demo 的"环境"是几十行的状态机模拟（三工具、refunded 状态位），真实流水线按 L374 用可重置沙箱 + 测试/数据库断言/状态差异检查，开放式沟通质量还要 Rubric 与模型评判并人工抽样校准——demo 只覆盖"可执行条件"这一半；② demo 的候选轨迹是手工常量，真实流水线从模型采样多条候选再筛选（拒绝采样/RFT，chapter8.md L354），验证器只筛不改；③ demo 的违规标签由固定规则归因（缺身份核验=顺序/身份、金额不符=金额相等性、退错订单=refundable 检查，另有防重复退款的"重复退款"标签，本数据未触发），工业实现中"无法归因的失败"交给人工抽样，demo 直接 fail 硬退——验证器自身 bug 不应被静默放过。
- **入口说明**：规格允许 `run.js/run.py`，本 demo 按 agent-lab 统一约定取 `main.ts`（erasable TS，`node main.ts` 直接运行）；逻辑与规格四段流水线一一对应。
