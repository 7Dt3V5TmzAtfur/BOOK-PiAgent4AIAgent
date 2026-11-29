# 08-task-verify —— 任务模板→合成实例→任务/轨迹双验证→隔离过滤出训练数据

## 30 秒版本

**一句话定理**：模板换表皮必须保难点；双验证筛轨迹，被拒轨迹不是垃圾。

```mermaid
flowchart TB
    A["任务模板 + 固定替换表"] --> B["合成 3 个实例：可换字段全不同"]
    B --> C["必留关系与约束原样保留"]
    C --> D["任务验证：条件充分/可完成/参考正确"]
    D --> E["6 条候选轨迹放进重置环境重演"]
    E --> F{"轨迹验证：结束状态/顺序/约束"}
    F -->|"PASS"| G["train.jsonl 3 行"]
    F -->|"FAIL"| H["rejected.jsonl 3 行带违规标签"]
    G --> I["去重 + 输入侧泄漏隔离检查"]
```

**开始前你需要知道的 3 件事**

- 合成实例要放进可重置环境运行，才能知道新题是否保留原来的难点（chapter8.md L370）。
- 两类验证分工：任务验证答"这道题能不能做"，轨迹验证逐条核"这条做法对不对"（chapter8.md L372）。
- 训练/评估要隔离去重，参考答案留在验证侧（chapter8.md L378）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行；v26.4.0 实测，旧版行为未实测（22.6–23.5 加 `--experimental-strip-types`），无构建步骤。
- 无需本地 LLM 服务：零网络、零随机、零时间依赖，entry 时间戳全部固定（needsLLM=false）。
- 无外部夹具：任务模板、替换表、6 条候选轨迹全部在 main.ts 内以常量构造。

## 后做什么

```bash
cd agent-lab/demos/08-task-verify
node main.ts
```

无参数。运行后在 demo 目录写出 `train.jsonl` 与 `rejected.jsonl`（覆盖旧文件）。

## 会得到什么结果

真实运行（exit 0，两次输出逐字节一致）要点，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
[1] task-1: user=U-9001 | A-1001(已签收,不可退,实付39.9)
    / A-1002(已发货未签收,可退,实付59.0) | constraints 4 条原样保留      ← [a]
    task-2/3 换 U-9002/B-2001/B-2002(128.5) 与 U-9003/C-3001/C-3002(7.25)
[2] task#1 PASS refundable=A-1002 amount=59.0
    task#2 PASS B-2002 128.5    task#3 PASS C-3002 7.25                  ← [b]
[3] 甲=标准序列 identify_user→get_order(可退单)→refund(可退单,实付)
    乙按实例轮换违规：跳过身份核验 / 实付+10 / 退已签收不可退单
    traj#1-乙 FAIL(缺身份核验)  #2-乙 FAIL(金额不符)  #3-乙 FAIL(退错订单) ← [c]
[4] wrote train.jsonl (3 行) / rejected.jsonl (3 行)
    去重检查: 3 个训练样本两两输入互不相同: PASS                         ← [d]
    隔离检查: 输入部分不含参考金额/订单状态词/约束清单: PASS             ← [e]
[5] train=3 rejected=3 / demo 完成
```

数字稳定性：纯本地确定性输出，数字逐次可复现。`train.jsonl` 每行 `{"task_id","messages"}`（9 条消息），`rejected.jsonl` 每行 `{"task_id","violations"}`。

## 观察什么

- 看输出 [a]：可换字段（user_id/订单号/实付金额）逐实例全不同，hard_relation 与 4 条 constraints 原样保留（chapter8.md L370）。把某行 paid 改成与另一行相同再跑，[1] 以退出码 1 拒绝（已实测）。
- 看输出 [b]：参考结果由实例状态推出而非抄模板。任务验证只答"能不能做"——恰有一单可退，合规序列必然可构造（chapter8.md L372）。
- 看输出 [c]：traj#1-乙 的退款在环境里真的执行成功、金额正确——单看结束状态会误判合格，是调用顺序检查把它拦下。三条 FAIL 恰好落在三类约束的三个不同落点。
- 看输出 [d]：去重比较的是 messages 全量输入，task_id 不同不算去重证据（chapter8.md L378）。
- 看输出 [e]：get_order 的 toolResult 出现金额与状态不算泄漏——那是环境反馈不是任务输入。把"已发货未签收"抄进 user 消息再跑，隔离检查 FAIL 退出码 1（已实测）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 任务验证 | validateTask 三类断言（main.ts:95 起） | 无对应环节——Pi 无训练实现 | 参考结果由实例状态推出（chapter8.md L370） |
| 轨迹验证 | simulate 三类断言，重置环境重演（main.ts:224 起） | 无对应环节 | 轨迹自带 toolResult 只用于对账，不一致即验证器 bug |
| entry 形态 | 线性 parentId 链，全为 message entry | SessionEntryBase/SessionMessageEntry 树形协议（session-manager.ts:57-67） | 候选轨迹不需要分叉 |
| 路径回溯 | 复刻 buildSessionPath，恒等 | 同函数支持叶子落兄弟分支（session-manager.ts:390-416） | length 断言防"链被改成树" |
| 消息投影 | toolCall→tool_calls、toolResult→role:"tool" | 四类 entry 投影（session-manager.ts:439-466） | 与 08-sft-export 同式，产出可拼同一数据集 |
| 候选来源 | 手工常量 6 条轨迹 | 无对应环节 | 真实流水线按拒绝采样多条再筛（chapter8.md L354） |

边界：demo 的环境是几十行状态机模拟，真实流水线按 L374 用可重置沙箱加状态断言，开放沟通质量还要 Rubric 与模型评判。被拒轨迹带违规标签保留，可改造成 DPO rejected 或恢复任务（chapter8.md L376）；demo 只标注不改造。

出处：chapter8.md L322、L354、L370、L372、L374、L376、L378；Pi `pi/packages/coding-agent/src/core/session-manager.ts`——:57-67（SessionEntryBase/SessionMessageEntry）、:390-416（buildSessionPath）、:439-466（sessionEntryToContextMessages 投影 message/custom_message/branch_summary/compaction 四类 entry）；08-sft-export `main.ts:112-143`（同式消息映射）。
