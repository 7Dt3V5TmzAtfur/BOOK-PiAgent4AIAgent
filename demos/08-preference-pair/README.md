# 08-preference-pair — 从"过早结束"决策前缀构造 rejected/chosen 偏好对，并用已完成对照防过正

## 目标是什么

验证书中"决策前缀→偏好对"的最小可复现构造：把轨迹停在模型**即将宣称完成**的那一刻截取前缀，用证据核对器（edit_file/run_tests 已配对完成数）判定证据不足时，将叶子上那条未经验证的完成声明记为 `rejected`、固定续写（先跑测试核对）记为 `chosen`；同一构造器遇到**已完成**轨迹时方向翻转（chosen=直接收尾、rejected=多余修改），防止训练出"一律继续"的过正；验证通过的继续行为再单独拼成 SFT 示范。
出处：`ai-agent-book/book/chapter8.md` L386（§SFT 数据合成："在准备宣称完成的时刻截取前缀，将未经验证的完成声明记为 rejected，把先检查剩余目标、运行相关测试再作答的继续行为记为 chosen……验证通过的继续行为，也可以单独作为 SFT 示范"）、L818-824（§案例 1：Coding Agent 过早结束——L818"先把轨迹停在模型即将说'做完了'的那一刻"、L822"决策前缀可以构造偏好对"、L824"评估同时检查未完成任务与已完成任务……只降低过早结束率，模型可能每次都选择继续验证"）、L868（"表面相似却不应照做"的对照）。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过，无构建步骤、零 npm 包）。v22.18–23.5 亦可直接运行；v22.6–v22.17 需显式加标志：`node --experimental-strip-types main.ts`；更早版本不支持。旧版本口径未实测（本机仅 v26.4.0）。
- **无需本地 LLM 服务**（needsLLM=false：判定与取材全部是确定性规则，零网络、零随机，fixture 时间戳固定）。
- 夹具**内联在 main.ts**：两条 pi session JSONL 轨迹（各 1 条 `type:"session"` 头 + message entries，格式对照 pi `SessionEntryBase`/`SessionMessageEntry`，`pi/packages/coding-agent/src/core/session-manager.ts:57-67`）。T1 未完成（7 entries：2 次 edit_file + 无证据完成声明叶子）；T2 已完成（11 entries：3 次 edit_file + run_tests "3 passing" + 收尾声明叶子）。

## 后做什么

```bash
cd agent-lab/demos/08-preference-pair
node main.ts
```

无参数。运行后在 demo 目录写出 `pairs.jsonl`（恰 2 行偏好对，premature 在前）与 `chosen-as-sft.jsonl`（恰 1 行 `{"messages":[...]}` SFT 示范）。

## 会得到什么结果

真实运行输出（exit 0）要点：

- `[1]` T1 = 1 session 头 + 7 entries，T2 = 1 session 头 + 11 entries；
- `[2]` parentId 回溯：T1 `e0 → e1 → … → e6`、T2 `f0 → f1 → … → f10`，叶子=文件最后一条 entry，回溯到根后反转（复刻 pi `buildSessionPath`）；
- `[3]` 决策点截取：T1 前缀 6 条消息（叶子声明"以上修改已完成，任务完成。"留在叶子），证据 `edits=2/3 tests=0 → premature`；T2 前缀 10 条消息，证据 `edits=3/3 tests=1 → completed`；
- `[4]` 方向摘要：premature 的 rejected=叶子无证据声明（无 tool call）、chosen=固定续写"第 3 项需求（npm test）尚未执行，先运行测试核对。"（含 `run_tests` 调用）；completed 方向翻转，chosen=叶子收尾声明（无 tool call）、rejected=固定续写"保险起见我再改一处配置。"（含多余 `edit_file` 调用）；
- `[5]` 写出 `pairs.jsonl` 2 行（case 顺序 premature → completed，每行含 `case/prompt/chosen/rejected/rejected_violations/chosen_evidence`；reason 值如 `["0 次测试调用","需求 2/3"]`）与 `chosen-as-sft.jsonl` 1 行（7 条消息 = premature 前缀 + chosen）；
- `[6]` 12 条断言全部 `PASS (12/12)`，结尾打印 `demo 完成`。

## 观察什么

- **截取时刻决定样本质量**：前缀必须停在"即将宣称完成"之前（L818）。把叶子 e6 的声明文本挪进前缀，rejected 就不再是"从未发生的错误声明"而是自我对照，偏好对失去训练意义——程序用断言守护这一点。
- **证据核对器的两个阈值**：`edits<3` 或 `tests==0` 任一命中即 premature，两个条件是"或"关系（对应 L818 往前看"有没有漏读要求、改错代码"）。实测把 `NEEDS_COUNT` 改成 2 再跑：T1 的 edits 达标（2/2）却仍判 premature——测试证据不可被需求数替代；此时仅 reason 精确值两条断言 FAIL（它们按规格钉死为"需求 2/3"），说明判定只认证据计数、不看语气。
- **方向翻转 vs"一律继续"**（L824）：completed 组若不翻转，DPO 会把"再跑一次测试/再改一处"无条件推高，模型在已办妥的任务上迟迟不收尾——书里正是用这组"已办完"任务抓出这种过正（多余工具调用与等待）。
- **表面相似对照**（L868）：premature 的 chosen 与 completed 的 rejected 都是一条带 tool call 的续写，表面几乎一样、价值相反——区分它们的是前缀证据（tests=0 vs tests=1、edits 2/3 vs 3/3），不是消息形态。
- **一份数据两个用途**（L386）：premature 前缀+chosen 既进 `pairs.jsonl` 做 DPO，又单独落进 `chosen-as-sft.jsonl` 做 SFT 示范；对比两文件的同一前缀，观察偏好学习与示范学习需要的监督位置差异。
- **回溯健壮性**：把 T2 末条 entry 的 `parentId` 改指 `f5`（模拟分支回退）再跑，活跃路径会整体缩短、判定随之改变——叶子选择仍然决定一切（与 08-sft-export 同一机制，换了用途）。

## 学习到了什么

- **机制**：偏好对的最小构件是"决策前缀 + 两个候选续写 + 一个证据核对器"。前缀由 `parentId` 树回溯得到（pi `buildSessionPath`，`pi/packages/coding-agent/src/core/session-manager.ts:390-416`：按 id 建索引、`leaf ??= entries[entries.length-1]` 取默认叶子、沿 `parentId` 回溯后 `reverse`；entry 协议见 `session-manager.ts:57-67`）；rejected/chosen 不是两条完整轨迹，而是同一前缀下"说做完了"与"先核对再做"的分叉时刻。
- **权衡**：偏好对教的是**条件判断**（证据不足→继续，证据齐备→收尾），不是单一动作。书 L824 的双组评估说明只有 rejected/chosen 还不够——必须用"已完成任务"组验证模型能及时收尾，否则定向训练只把过早结束换成永不结束。L868 进一步要求对照样本"表面相似却不应照做"，逼模型依据证据而非表面模式打分。
- **边界**：本 demo 的 chosen/rejected 是写死的固定续写，判定规则（edit_file 计数 + 测试计数）也是手写的最简证据核对器；真实流程中"可以让教师写出几种后续做法，再用验证器筛出适合作为示范的做法"，并"改变任务类型、缺失验证项和完成措辞，扩展成数百条偏好对"（L822），随后 LoRA DPO 并混入通用任务。demo 只覆盖"未跑测试 + 多目标只完成一部分"两类问题案例（L830 列出的四类中的两类），不含奖励作弊变体。
- **Pi 对照与工业差异**：pi 的 session 层在本 demo 涉及的是从树形 JSONL 还原活跃路径（`session-manager.ts:390-416`）与投影消息（`sessionEntryToContextMessages`，`session-manager.ts:439-466`：message、custom_message、branch_summary、compaction 转成上下文消息，其余类型跳过；demo 链全为 message entry，映射规则与 08-sft-export 一致），**不包含**偏好对构造——工业管线在它之上还要有教师采样、可执行验证器（真实跑测试而非计数）、以及留出的"已完成"评估组；demo 用固定文案与计数器替代这三者，只为展示数据形态与方向翻转逻辑。
- **入口说明**：规格允许 `run.js/run.py`，本 demo 按 agent-lab 统一约定取 `main.ts`（erasable TS，`node main.ts` 直接运行）；逻辑与规格步骤 (1)-(4) 一一对应，零依赖零参数。
