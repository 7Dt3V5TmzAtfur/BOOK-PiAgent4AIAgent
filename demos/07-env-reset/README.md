# 07-env-reset —— 评估环境五要素与复位泄漏（第 7 章 demo，确定性）

## 30 秒版本

**定理**：复位不干净，上轮残留会给本轮白送满分——假阳性比崩溃更危险。

```mermaid
flowchart TB
    D["要素：数据集"] --> RUN["跑一轮评测"]
    E["要素：环境状态与复位"] --> RUN
    T["要素：工具粒度"] --> RUN
    RU["要素：Rubric 断言"] --> RUN
    P["要素：执行协议"] --> RUN
    E --> RS["复位两段式：先恢复基线，再叠故障"]
    E -->|"跳过复位"| L["上轮残留进本轮"]
    L --> FP["零操作得满分 = 假阳性"]
    RUN --> OK["runA：复位正确，两遍得分一致"]
```

**开始前你需要知道的 3 件事**

- 评估环境五要素：数据集、环境状态与复位、工具粒度、Rubric、执行协议（chapter7.md L133-143）。
- 清理与初始化要配合，上轮的设置变化不得进下轮——runB 的靶子（chapter7.md L137）。
- 双控分工：客服操作运营商后台，用户模拟器有独立设备工具（chapter7.md L66）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零依赖，只用 `node:fs`/`node:path`，无需 `npm install`。
- **不需要 LLM**：客服与用户模拟器都是脚本化策略，全程确定性，两次运行输出逐字节一致。
- 唯一写动作是向 demo 目录写 `env-report.json`；无子进程、无沙箱。

## 后做什么

```bash
node main.ts
```

- 无参数、非交互，不到 1 秒跑完。
- 输出定序：[1] 五要素与可解性 → [2] runA 两遍 → [3] runB 泄漏 → [4] runC 诊断 → [5] 写 env-report.json。

## 会得到什么结果

```text
# 真实运行（<1s，退出码 0，确定性）；「← [x]」为本 README 标注，非 demo 输出
[1] 五要素清单：数据集 2 题、客服工具 4 个、用户工具 4 个
    可解性：两题均"开局断言未满足 → 通过"，并打印断言←工具覆盖（A3←runSpeedTest） ← [a]
[2] runA：轮5 用户→toggleAirplaneMode()，状态 airplaneMode: true→false
    两遍轨迹逐行相同，得分(ENV_ASSERTION)=3/3=1.00
    runA 两遍得分一致（复位正确）：1.00 vs 1.00 → ✔                           ← [b]
[3] runB 第二遍前残留：airplaneMode=false deviceRoaming=true
    speedTest={"mbps":275,"rating":"excellent"}（全是上一遍遗留）              ← [c]
    第二遍开局断言预检（未做任何操作即已满足）→ 3/3 全 ✓
    ⚠ 复位泄漏警告：零操作得满分 = 假阳性                                     ← [d]
[4] runC 断言明细：✓ A1、✓ A2、✗ A3 期望="excellent" 实际=speedTest=null       ← [e]
    诊断：问题定位到「未引导测速」，而不是笼统的任务失败
[5] env-report.json：runB.falsePositive=true；每遍 stopReason 与 score 独立两字段 ← [f]
demo 完成
```

全程脚本化、零外部依赖，两次运行输出逐字节一致；分数不依赖任何模型表现。

## 观察什么

- 看输出 [a]：可解性检查要求开局断言未满足、每条断言有工具可达。开局即满分的题会被这道门挡住（chapter7.md L239）。
- 看输出 [b][c]：同一评分器同一道题，唯一差别是 `reset` 布尔值。runA 复位后开局预检 0/3、runB 跳过复位后 3/3（chapter7.md L137）。
- 看输出 [b]：runA 侧的 0/3 不进控制台。要去 `env-report.json` 的 `runA.passes[1].preAssertions` 对照，或从轨迹推断——第 2 遍重新出现故障才是复位生效。
- 看输出 [c]：残留的不只是设置，还有"测速证据"。新策略从不测速，A3 照样通过——验收凭据跟着泄漏才是假阳性的可怕之处。
- 看输出 [d]：得分 1.00 与 runA 完全一致，但工具调用 0 次。只看分数聚合发现不了泄漏，必须对照操作数这类过程量（chapter7.md L121）。
- 看输出 [e]：失败被定位到单条断言加"runSpeedTest 从未被调用"，不是笼统失败。程序化检查的价值就是知道哪些条件未满足（chapter7.md L277）。
- 看输出 [e]：runC 用户明确拒绝确认，得分仍按环境断言算。对话确认与环境断言是两条证据链（chapter7.md L44-46）。
- 看输出 [f]：把客服策略加长到 13 步以上可触发 `budget-exhausted`，得分仍按最终断言算。终止原因与得分互不污染（chapter7.md L143）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 环境隔离 | 常驻 BASELINE 加深拷贝复位（main.ts:75-76） | 先存旧值再覆盖 HOME 等环境变量，返回恢复闭包（harness.ts:82-100） | Pi 隔离进程环境；demo 隔离内存数据树 |
| 初始化夹具 | `applyInitializationActions` 往基线叠故障（main.ts:75-76） | `seedWorkspace` 把 workspaceFiles 写入隔离目录，越界即抛（harness.ts:225-236） | 同一思想：往干净状态上写夹具 |
| 运行隔离根 | 用"每次深拷贝基线"模拟新目录 | 每次运行 `mkdtemp` 新建独立隔离根（harness.ts:283） | Pi 从根上杜绝轮与轮共享状态 |
| 清理 | 反着演示"不删"会发生什么 | finally 删目录并恢复环境变量，失败聚合上抛（harness.ts:419-446、:448-455） | Pi 用"用完即删"保证零泄漏并报警 |
| 泄漏证据 | `leftoverAtStart` 把残留打印成证据 | 泄漏只能靠删干净来防，防不住时报错（harness.ts:448-455） | demo 牺牲真实度换肉眼可对照的机制演示 |
| 协议与评分对齐 | 用户对设备状态先调工具再回答，确认阈值取自 rubric 断言（main.ts:190-193/:220-242） | 轨迹事件只有 user/assistant/toolResult 三类，无用户模拟器协议层（harness.ts:190-223） | 协议从评分推导，两者不漂移（chapter7.md L38/L40） |

边界：envState 是单棵内存 JSON 树，真实环境泄漏面大得多；可解性检查抓不住"断言字段改名后静默失效"这类病；复位换来每轮相互独立，是 Pass^k 的统计前提（chapter7.md L96）；用户确认阈值从 rubric 推导是把双刃剑——改 rubric 会悄悄改变对话行为；`budget-exhausted` 分支默认运行不触发，只是字段齐备。

出处：书 `ai-agent-book/book/chapter7.md` L38/L40/L44-46/L66/L96/L121/L133-143/L239/L277；`main.ts`（数据 :32-71、复位 :75-76、工具 :111-171、断言 :174-187、确认阈值 :190-193、协议 :200-276、userRespond :220-242、toolForTarget :287-292、runB 预检打印 :342-343）；Pi `pi/packages/evals/src/harness.ts:82-100、:225-236、:283、:419-446、:448-455、:190-223`。
