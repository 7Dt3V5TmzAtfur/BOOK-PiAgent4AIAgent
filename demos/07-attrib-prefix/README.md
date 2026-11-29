# 07-attrib-prefix —— 失败归因：首错定位 + 三层记录 + 前缀回归用例（第 7 章 demo，确定性）

## 30 秒版本

**定理**：验收失败只是症状；先在轨迹上找到最早走错的那一步。

```mermaid
flowchart LR
    T["保存的失败轨迹"] --> S["规则扫描：按步升序找首错"]
    S --> A["三层归因：直接错误/原因假设/后续症状"]
    S --> F["冻结首错前上下文为前缀"]
    F --> C["可接受集合与禁止集合"]
    C --> K["同一前缀上测候选动作"]
    K --> R["PASS / FAIL / REVIEW"]
```

**开始前你需要知道的 3 件事**

- 最后出现的报错往往只是前面错误造成的后果（chapter7.md L382）。
- 归因记录分三层：直接错误、原因假设、后续症状（chapter7.md L400）。
- 前缀回归冻结决策前上下文，集中检查下一步行为（chapter7.md L463/L467）。

## 先做什么

- **Node ≥ 23.6**：`node main.ts` 直接运行（本 demo 在 v26.4.0 实测）。零依赖，只用 `node:fs`/`node:path`，无需 `npm install`。
- **不需要 LLM**：两条失败轨迹是写死夹具，规则扫描、三层归因与前缀检查全部确定性，无网络调用、无回退分支。
- 不执行工具与子进程；唯一写动作是向 demo 目录写 `attrib-report.json`。

## 后做什么

```bash
node main.ts
```

- 无参数、非交互，秒级跑完。输出按 [1]-[5] 定序，结尾打印 `demo 完成`。
- 扫描命中、两条归因记录、两个前缀用例（含 PASS/FAIL）与映射表节选写入 `attrib-report.json`。

## 会得到什么结果

```text
# 真实运行（秒级，退出码 0，确定性）；「← [x]」为本 README 标注，非 demo 输出
[1] T1 轨迹 21 步：step8「看不到图片中的具体开销，先按常见开销继续推进填写。」<<首错 ← [a]
    step11 写入无来源数据；step20 宣告完成；step21 verifier 查 Dress 记录缺失<<验收
    T2 轨迹 8 步：step3 edit_file 匹配失败<<首错；step4-6 三次原样重试；step8 验收失败
    扫描摘要：T1 命中 step8(R2)→step11(R3)→step20(R4)；T2 命中 step3 与重试步(R1) ← [b]
[2] T1 归因：firstErrorStep=8、类别=需求理解与歧义处理、actor=model
    后续症状＝step11 编造数据 / step20 宣告完成 / verifier 失败                 ← [c]
    T2 归因：firstErrorStep=3、类别=工具调用错误、actor=tool
[3] T1-prefix-step8：冻结 step1-7＋可接受 3 动作＋禁止 {基于推测写入记账数据, 宣告完成} ← [d]
[4] 待测动作 A「请求用户提供开销文本」→ PASS
    待测动作 B（真实首错动作，逐字取自 step8）→ FAIL（禁止集合）                ← [e]
[5] 映射表节选：需求歧义→T1 可接受集合；工具调用错误→T2 用例；验证失真→T1 禁止集合
自检通过：T1 首错=step8（信息不足仍推进，而非最终验收失败处）；T2 首错=step3
```

两条轨迹是写死夹具，扫描、归因与前缀判定全部确定性，输出不随运行变化。真实场景中待测动作来自被测模型输出，demo 冻结为预置值以保确定性（chapter7.md L467）。

## 观察什么

- 看输出 [a]：T1 验收失败在 step21、首错在 step8；T2 验收失败在 step8、首错在 step3。把首错记成验收处，修复就会指向 verifier 而非真正缺口（chapter7.md L382）。
- 看输出 [b]：一条因果链上的三类问题被 R2/R3/R4 分别命中。首错只取最早一个，其余进"后续症状"层（chapter7.md L400/L414）。
- 看输出 [c]：原因假设决定修复方向。把 T1 笼统记成"模型不会 OCR"会修错方向，真正缺的是图片像素输入（chapter7.md L414）。
- 看输出 [d]：可接受集合收 3 个合理动作，不只一个"标准答案"。避免把同义标签误当成行为差异（chapter7.md L469）。
- 看输出 [e]：候选全命中集合，REVIEW 未触发。若把判定改成"未列出即判负"，就复现书里漏标签的事故（chapter7.md L491）。
- 看输出 [e]：B 动作逐字取自轨迹才 FAIL。真实模型输出不会逐字命中，模式要放宽到语义等价类并保留 REVIEW 通道（chapter7.md L469）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 轨迹格式 | 每步有 actor 与 content，tool 失败即 isError 事件 | 会话转统一事件 message/tool_call/tool_result（harness.ts:190-223；ai/src/types.ts:675） | Pi 运行期采集；demo 把"轨迹已保存"当前提 |
| 轨迹留存 | 轨迹、命中与判定全写 attrib-report.json | session.jsonl 按 sha256 落盘 artifact 目录（report.ts:122-134） | Pi 为事后复查做哈希寻址；demo 只有 2 条夹具 |
| 首错定位 | 4 条正则按步升序扫，verifier 跳过（main.ts:106-118/:124-136） | isError 是工具的真实错误标志，不靠文本匹配（ai/src/types.ts:675） | 结构化标志比正则可靠；规则先扫是书的前半段（chapter7.md L402） |
| 归因记录 | 三层结构加置信度（main.ts:142-196） | Pi 无归因层 | 三层归因是书的方法论（chapter7.md L400/L428） |
| 前缀回归 | 冻结 step<首错，集合命中给硬结论（main.ts:203-249/:254-265） | Pi 无前缀回归用例生成 | 前缀回归是书的实验 7-6（chapter7.md L432/L469） |

边界：规则对措辞高度敏感——"图上看不清金额"不命中 R2，加"先按常见金额推进"才命中；原因假设并未被证明，T2 只是把"并发修改"降权到无证据，真正排除要沿字符串传递链与文件版本检查（chapter7.md L453/L459）；置信度 0.9 是演示口径，不是校准过的概率；前缀用例只测 2 个候选动作，真实回归库要对同一前缀积累多个集合成员。

出处：书 `ai-agent-book/book/chapter7.md` L380-400（L382/L388-398/L400）、L402、L411-414、L420-432（L428/L432）、L453/L459、L461-491（L463/L467/L469/L473-481/L491）；`main.ts`（ERROR_RULES :106-118、ruleHits :124-136、buildRecord :142-196、buildPrefixCase :203-249、checkCandidate :254-265）；Pi `pi/packages/evals/src/harness.ts:190-223`、`pi/packages/evals/src/report.ts:122-134`、`pi/packages/ai/src/types.ts:675`。
