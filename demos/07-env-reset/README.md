# 07-env-reset：评估环境五要素与复位泄漏 —— 迷你双控环境（确定性）

## 目标是什么

验证第 7 章「评估环境·五个组成要素」的完整机制：把一个 telecom 迷你双控环境按五要素组织起来（数据集 L135 / 环境状态与复位 L137 / 工具粒度 L139 / Rubric L141 / 执行协议 L143），再跑三种对照运行——**runA 正确复位**（每轮 resetToBaseline()+initializationActions，两遍得分一致）、**runB 复位泄漏**（跳过复位后环境残留上轮设置变化，零操作得满分=假阳性）、**runC 断言诊断**（单条断言失败把问题定位到"未引导测速"）。

出处：`ai-agent-book/book/chapter7.md` L133-143（五要素；其中 L137"清理与初始化需要配合，避免上一轮的充值或设置变化进入下一轮"是 runB 的靶子，L143"结束原因与任务得分分别记录"是 stopReason/score 分离的出处）；L44-46（`reward_basis=ENV_ASSERTION` 只计环境断言）；L66（双控：客服操作运营商后台、用户模拟器拥有独立设备工具）；L239（初始状态可解性检查："检查实例是否可解、初始状态是否符合任务定义"）；L277（"程序化检查也能提供诊断信息……分别检查漫游设置、流量余额和充值动作，就能知道哪些条件尚未满足"）。事实锚定 L40（设备状态必须调工具后回答）、渐进式信息透露 L38（knownInfo 与需查询信息分开）。

## 先做什么

- **Node ≥ 23.6**（`node` 直接运行 `.ts`；本 demo 在 Node v26.4.0 实测通过）。零依赖，只用 `node:fs`/`node:path`，无需 `npm install`。
- **不需要本地 LLM 服务**：`needsLLM=false`，客服与用户模拟器均为写死在代码里的脚本化策略，全程确定性——两次运行输出逐字节一致（已实测 diff 相同）。
- 唯一的写动作是向 demo 目录写 `env-report.json`；无子进程、无沙箱。

## 后做什么

```bash
node main.ts
```

- 无 CLI 参数、非交互、全自动，运行时长 <1 秒。
- 输出顺序固定：`[1]` 五要素清单 + 可解性检查 → `[2]` runA 两遍逐步轨迹与得分 → `[3]` runB 泄漏对比 → `[4]` runC 断言明细与诊断 → `[5]` 写 `env-report.json` → `demo 完成`。

## 会得到什么结果

（以下为真实运行 `node main.ts` 的输出要点，exit code 0）

- **[1] 五要素清单**：数据集 2 条任务（`T1-roaming-fr` 断言 A1/A2/A3、`T2-low-data` 断言 B1/B2，均 `rewardBasis=ENV_ASSERTION`）；工具接口列出客服侧 4 个（getCustomerByPhone/getLineUsage/enableRoaming/topUp，"查询与操作分离，无『一键修复』工具"）与用户侧 4 个（checkStatusBar/toggleAirplaneMode/toggleDeviceRoaming/runSpeedTest，"双控 L66"）；可解性检查两题均"初始化后 3/3（2/2）条断言未满足（开局非满分）→ 可解性=通过"，并打印每条断言←工具的覆盖映射（如 `A3←runSpeedTest`）。
- **[2] runA 两遍逐步轨迹**：每步打印工具调用+状态变化，如 `轮5 用户→toggleAirplaneMode() 结果 飞行模式=false` / `状态变化：device.airplaneMode: true→false`；第 1 遍与第 2 遍轨迹逐行相同（轮次 8/12、工具调用 6 次、终止原因=natural-stop），均 `得分(ENV_ASSERTION)=3/3=1.00`；结尾 `runA 两遍得分一致（复位正确）：1.00 vs 1.00 → ✔`。
- **[3] runB 泄漏对比**：第一遍 3/3 后打印 `第二遍开始前未复位，残留状态：airplaneMode=false deviceRoaming=true speedTest={"mbps":275,"rating":"excellent"}（全是上一遍遗留）`；第二遍开局断言预检**未做任何操作即 3/3 全满足**；第二遍摘要 `reset=否（复位泄漏） 轮次 0/12 工具调用 0 次 …… 得分=3/3=1.00`；结尾 `⚠ 复位泄漏警告：零操作得满分 = 假阳性`。
- **[4] runC 断言诊断**：客服策略跳过"引导测速"后轨迹 7 轮（用户在结尾回复"你还没让我测速，按约定我不能确认问题是否恢复"）；得分 `2/3=0.67`；断言明细逐条打印——`✓ A1`、`✓ A2`、`✗ A3 测速结果为 excellent：期望="excellent" 实际=speedTest=null（本轮从未运行测速）`；诊断行把 A3 失败与轨迹中 `runSpeedTest` 从未被调用连起来，"问题定位到『未引导测速』，而不是笼统的任务失败"。
- **[5] env-report.json**：写入 demo 目录，含 `solvability`、`runA{passes, scoresConsistent:true}`、`runB{pass1, pass2{reset:false, leaked:true, toolCalls:0, score:1, falsePositive:true, leftoverAtStart}}`、`runC{failedAssertions:["A3"], diagnosis}`，每遍的 `stopReason` 与 `score` 是两个独立字段。最后一行 `demo 完成`。

## 观察什么

- **runA 第 2 遍 vs runB 第 2 遍的开局断言预检**：runA 复位后 0/3 满足（故障被重新建立），runB 跳过复位后 3/3 满足（残留）。两遍跑的是同一条评分器、同一道题，唯一差别是 `reset` 布尔值——这就是 L137"清理与初始化需要配合"的可执行形式。**注意两侧证据的可见位置不同**：控制台只为 runB 第 2 遍打印开局预检（`第二遍开局断言预检（未做任何操作即已满足）→` 3/3 全 ✓，main.ts:342-343）；runA 侧的 0/3 不进控制台，要去 `env-report.json` 的 `runA.passes[1].preAssertions` 对照（实测 A1/A2/A3 全 `pass=false`），或在控制台从轨迹间接推断：runA 第 2 遍轮4 的 `checkStatusBar()` 重新返回 `airplaneMode:true`、轮5 重新执行 `toggleAirplaneMode`，说明故障已被复位重建，而非残留。
- **泄漏泄漏的不只是"设置"，还有"证据"**：残留清单里 `speedTest={"mbps":275,"rating":"excellent"}` 也是上一遍的产物。即使新策略从不测速，A3 也照过。复位不干净会让"验收凭据"跟着泄漏，这正是假阳性比崩溃更危险的原因。
- **得分相同 ≠ 测到了同一能力**：runB 第 2 遍得分 1.00 与 runA 完全一致，但工具调用 0 次。只看分数聚合（Pass^k 之类）发现不了泄漏，必须对照轨迹/操作次数这类过程量——对应书 L121"最终状态相同的两条轨迹，成本可能不同"的邻居问题：状态相同也可能根本没干活。
- **runC 的诊断粒度**：失败被定位到单条断言 A3 + "轨迹中 runSpeedTest 缺席"这一具体动作缺口，而不是笼统的"任务失败"。对照 L277 的原话：程序化检查的价值就是"知道哪些条件尚未满足"；再进一步把检查结果与调用轨迹连接（L277 末句），才能定位到"哪一步没做"。
- **工具粒度（L139）如何制造 runC 这类失败**：客服侧没有"修复上网问题"的一键工具，修复必须经"引导用户 → 用户侧工具"的跨侧协调（双控 L66）。粒度越贴近被测能力，跳步（跳过引导测速）就越会在环境断言上现形；若提供一键修复，测试重点会滑向"何时调用"而掩盖诊断能力。
- **终止原因与得分分开记录（L143）**：`env-report.json` 里每遍都有独立的 `stopReason`（默认全部 natural-stop）与 `score`。把 `POLICY_T1` 加长到 13 步以上即可触发 `budget-exhausted`，得分仍按最终环境断言计算——两个通道互不污染（默认运行未触发 budget-exhausted，机制存在但未被演示）。
- **用户确认 ≠ 得分**：runC 里用户明确拒绝确认解决，但 reward_basis 只取环境断言（L44-46）；反过来 runB 里假阳性也与用户无关。盯住"对话里的确认"与"环境断言"这两条证据链如何分离。

## 学习到了什么

- **机制**：五要素落进一个文件的方式——数据集=声明式 `TaskDef` 数组（ticket/knownInfo/behaviorRules/initializationActions/envAssertions，类型与数据 `main.ts:32-71`）；环境状态=常驻 `BASELINE` 基线 + `resetToBaseline()` 深拷贝复位 + `applyInitializationActions()` 叠加故障（`main.ts:75-76`），复位次序严格对齐 L137"先恢复基础数据，再执行 initialization_actions"；工具=分两侧注册的 `Tool` 表（`main.ts:111-171`），查询与操作分离、无一键修复（L139）；Rubric=声明式断言 + `evalAssertions()` 逐条对照 envState，`rewardBasis` 只计环境断言（`main.ts:174-187`）；执行协议=`Step[]` 脚本策略 + 轮预算 12 + `stopReason` 与 `score` 分开返回（`main.ts:200-276`）。事实锚定：用户对 knownInfo 直接回答、对设备状态必须先调工具再回答（`userRespond`，`main.ts:220-242`），确认阈值 `confirmRatings()` 直接从 rubric 的测速断言推导（`main.ts:190-193`）——协议与评分不会漂移。可解性检查（L239）在 `[1]` 对两题做两件事：初始化后断言必须全 fail（开局非满分）+ 每条断言的 target 必须有工具可达（`toolForTarget`，`main.ts:287-292`）。
- **权衡**：复位的代价是每次跑一遍 deepClone+重建，换来的是"每轮相互独立"（Pass^k 的统计前提，书 L96）；跳过复位省一次清理，毁掉的是全部统计效度——runB 展示了泄漏如何把"测诊断与修复"退化成"测清理残不残留"。断言粒度细（3 条）→ 诊断强（runC 定位到未引导测速）；断言粒度粗（只看"网络恢复了吗"）→ 只能笼统失败。reward_basis 只取环境断言（L46），过程违规（如一次调多个工具）不改奖励但留在轨迹里——分数与过程评价是两条线（书 L70 的对照例）。
- **边界**：demo 的 envState 是单个内存 JSON 树，复位=深拷贝基线，泄漏面只有 5 个字段；真实环境的可变状态散落在文件系统/数据库/外部服务，泄漏面大得多（Pi 为此用整个临时目录树+环境变量快照）。可解性检查只抓得住"初始即满分"这类开局病，抓不住"断言字段改名后永远不满足"这类静默失效——断言 target 是字符串路径，rubric 与 envState 结构强耦合，改结构不会报编译错。用户确认阈值从 rubric 推导是把双刃剑：协议与评分不会漂移，但改 rubric 会悄悄改变对话行为。`budget-exhausted` 分支在默认场景不触发，只是字段齐备。
- **Pi 对照**（工业实现 vs demo）：
  - `pi/packages/evals/src/harness.ts:82-100` `applyIsolatedEnvironment`：覆盖 `HOME/USERPROFILE/PI_CODING_AGENT_DIR` 前先存旧值，返回恢复闭包——与 demo 的 `resetToBaseline()` 同一思想（快照+恢复），Pi 隔离的是进程环境，demo 隔离的是内存数据树。
  - `pi/packages/evals/src/harness.ts:225-236` `seedWorkspace`：把 `workspaceFiles` 逐条写入隔离 workspace 建立初始状态，路径越界直接 throw——对应 demo 的 `applyInitializationActions()`：初始化=往干净状态上写夹具；Pi 对"写到哪里"做安全检查，demo 的 target 解析器遇到未知路径在写时抛错。
  - `pi/packages/evals/src/harness.ts:283` `mkdtemp(join(tmpdir(), "pi-eval-"))`：每次运行新建独立隔离根目录（workspace/home/sessions），从根上杜绝轮与轮共享状态——demo 的 `BASELINE` 是常驻内存基线，靠每次深拷贝复现"新目录"语义。
  - `pi/packages/evals/src/harness.ts:419-446` `finally` 块：无论成败都 `rm(root, { recursive: true, force: true })`（L438）+ `restoreEnvironment()`（L442），cleanup 失败还会聚合成 AggregateError（L449-454）——Pi 用"用完即删"保证零泄漏，cleanup 失败被当成一等错误上抛；demo 反其道演示"不删"（runB）会发生什么，这正是工业 harness 把 cleanup 放进 finally 并把 cleanupErrors 与运行错误并列的原因。
  - **差异**：Pi 的隔离是进程级（环境变量+真实目录树+session dispose），泄漏只能靠"删干净"来防，且防不住时能报警；demo 是数据级（一个可变对象），把"残留"直接打印成证据（`leftoverAtStart`），牺牲真实度换来肉眼可对照的机制演示。Pi 的评分在 report 层聚合，demo 把"轨迹→断言→诊断"整条链展开打印，便于逐行对照 L133-143。
