# 08-preference-pair —— 决策前缀构造 rejected/chosen 偏好对并用已完成对照防过正

## 30 秒版本

**一句话定理**：同一"即将完成"前缀分叉两个续写；已完成组方向翻转防过正。

```mermaid
flowchart TB
    A["T1 未完成：edits 2/3 tests=0"] --> B["截取决策前缀（停在宣称完成前）"]
    B --> C["rejected：叶子上无证据完成声明"]
    B --> D["chosen：先跑 run_tests 核对再作答"]
    E["T2 已完成：edits 3/3 tests=1"] --> F["前缀证据齐备"]
    F --> G["chosen：叶子直接收尾，无 tool call"]
    F --> H["rejected：多余 edit_file 续写"]
    D --> I["pairs.jsonl 2 行 + chosen-as-sft.jsonl 1 行"]
    G --> I
```

**开始前你需要知道的 3 件事**

- 在准备宣称完成的时刻截取前缀；验证通过的继续行为可单独作 SFT 示范（chapter8.md L386）。
- 评估要同时检查未完成与已完成任务，防止"只降过早结束率、每次都选择继续"（chapter8.md L824）。
- 诊断卡要求配一个"表面相似却不应照做"的对照样本（chapter8.md L868）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行；v26.4.0 实测，无构建步骤、零 npm 包。v22.18–23.5 亦可直接运行，v22.6–v22.17 加 `--experimental-strip-types`，更早不支持。
- 无需本地 LLM 服务（needsLLM=false）：判定与取材全部是确定性规则，零网络、零随机。
- 夹具内联在 main.ts：T1 未完成（1 头 + 7 entries，2 次 edit_file + 无证据完成声明叶子）、T2 已完成（1 头 + 11 entries，3 次 edit_file + run_tests "3 passing" + 收尾叶子）。格式对照 pi SessionEntryBase/SessionMessageEntry（session-manager.ts:57-67）。

## 后做什么

```bash
cd agent-lab/demos/08-preference-pair
node main.ts
```

无参数。运行后在 demo 目录写出 `pairs.jsonl`（恰 2 行，premature 在前）与 `chosen-as-sft.jsonl`（恰 1 行 `{"messages":[...]}`）。

## 会得到什么结果

真实运行（exit 0）输出要点，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
[1] T1 = 1 session 头 + 7 entries；T2 = 1 session 头 + 11 entries
[2] parentId 回溯：T1 e0→…→e6、T2 f0→…→f10，叶子=文件末条 entry       ← [a]
[3] T1 前缀 6 条消息，证据 edits=2/3 tests=0 → premature               ← [b]
    T2 前缀 10 条消息，证据 edits=3/3 tests=1 → completed               ← [c]
[4] premature：rejected=叶子无证据声明（无 tool call）
    chosen="第 3 项需求（npm test）尚未执行，先运行测试核对。"+run_tests
    completed 方向翻转：chosen=叶子收尾声明（无 tool call）
    rejected="保险起见我再改一处配置。"+多余 edit_file                  ← [d]
[5] pairs.jsonl 2 行，含 case/prompt/chosen/rejected/
    rejected_violations（如 ["0 次测试调用","需求 2/3"]）/chosen_evidence ← [e]
    chosen-as-sft.jsonl 1 行 = premature 前缀 + chosen（7 条消息）       ← [f]
[6] 12/12 断言 PASS / demo 完成
```

数字稳定性：纯本地确定性输出，数字逐次可复现。叶子声明（"以上修改已完成，任务完成。"）留在叶子、不进前缀，由断言守护。

## 观察什么

- 看输出 [a]：回溯复刻 pi buildSessionPath——建索引、默认叶子、回溯后反转。把 T2 末条 parentId 改指 f5 再跑，活跃路径缩短、判定随之改变。
- 看输出 [b]：判定只认证据计数不看语气——edits<3 或 tests==0 任一命中即 premature。把 NEEDS_COUNT 改成 2，T1 达标（2/2）仍判 premature，仅 reason 断言 FAIL。
- 看输出 [c]：completed 前缀证据齐备，方向随之翻转。若不翻转，DPO 会把"再跑一次/再改一处"无条件推高，模型在已办妥任务上迟迟不收尾（chapter8.md L824）。
- 看输出 [d]：premature 的 chosen 与 completed 的 rejected 表面几乎一样（都带 tool call）、价值相反。区分靠前缀证据（tests=0 vs 1），不是消息形态（chapter8.md L868）。
- 看输出 [e]：rejected_violations 把违规项写进数据，被拒续写不是垃圾。前缀声明若挪进前缀，rejected 就成自我对照，偏好对失去训练意义（chapter8.md L818）。
- 看输出 [f]：同一前缀既进偏好对又落 SFT 示范（chapter8.md L386）。对比两文件可观察偏好学习与示范学习需要的监督位置差异。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 前缀来源 | 树回溯取活跃路径 | buildSessionPath 同式（:390-416） | demo 夹具是线性链 |
| entry 协议 | 两条 pi session JSONL 轨迹 | SessionEntryBase/SessionMessageEntry（:57-67） | 数据形态对齐便于对照 |
| 投影 | 链全为 message entry，映射同 08-sft-export | 四类 entry 投影（:439-466） | 投影不涉及偏好对构造 |
| 偏好对构造 | 固定续写 + 证据核对器 | 无任何训练实现 | 教师采样与验证器属工业管线 |
| 防过正 | 已完成对照组方向翻转 | 无对应机制 | 定向训练需"已办完"组抓过正（chapter8.md L824） |

边界：chosen/rejected 是写死的固定续写；真实流程由教师写多种续写、验证器筛选，可扩展成数百条偏好对（chapter8.md L822）。demo 只覆盖 L830 四类问题案例中的两类——未跑测试与多目标只完成一部分，不含奖励作弊变体。

出处：chapter8.md L386、L818、L822、L824、L830、L868；Pi `pi/packages/coding-agent/src/core/session-manager.ts`——:57-67（SessionEntryBase/SessionMessageEntry）、:390-416（buildSessionPath）、:439-466（sessionEntryToContextMessages 投影 message/custom_message/branch_summary/compaction 四类 entry）。
