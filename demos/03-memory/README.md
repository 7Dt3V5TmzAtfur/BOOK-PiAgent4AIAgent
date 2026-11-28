# 03-memory —— 记忆四格式 × 写入时冲突操作集

## 目标是什么

用 5 轮脚本对话驱动 LLM 逐轮输出 Mem0 式操作集（ADD/UPDATE/DELETE/NOOP，chapter3.md L229-237），在文件记忆库 sandbox/memory.json 上观察**写入时解决冲突**的成效与代价：矛盾信息（居住地北京→上海、过敏记录换主体更正）被 UPDATE 覆盖后旧值即刻退出活跃记忆库——这正是实验 3-2 中订阅记录逐轮消失的机理（L116-118）；四种存储格式的 TS 接口与格式路由规则对齐 L100-108。

## 先做什么

- Node ≥ 23.6（类型剥离直接跑 TS；本次验证环境 Node v26.4.0）。
- 本地 OpenAI 兼容 LLM 服务：`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（常量写在 main.ts 顶部）。若你的环境不同，改 main.ts 顶部三行常量即可。
- 本 demo **无确定性回退**：LLM 不可用时如实报错并以非 0 退出；LLM 返回非法 JSON 时打印原文、按 NOOP 继续走完流程（保证流程可观察）。

## 后做什么

```bash
node main.ts
```

无命令行参数。每次运行从空库开始并重置 `sandbox/memory.json`（保证可复现）；运行中每轮落盘一次，运行结束后可打开该文件查看 history 与删除标记。全程约 1 分钟（5 次 LLM 调用）。

## 会得到什么结果

一次真实运行（exit 0）的输出要点：

- **逐轮操作序列**：t1 两次 ADD simple_note（居住城市、订机票座位偏好）；t2 输出 `UPDATE simple_note → m1`，payload 为 `{"key":"居住城市","text":"用户住在上海"}`；t3 ADD 家庭出行偏好；t4 ADD advanced_json_card（`"key":"父亲花生过敏"`，含 `person:"父亲"`、`relationship:"用户父亲"`、`backstory`，`timestamp` 字段本次运行值为空串）；t5 输出两条 advanced_json_card 操作：对 m4 的 UPDATE（过敏原改为海鲜）+ 一条 ADD（本人花生过敏）。
- **每轮应用后各 format 条目数与内容**：最终 `simple_note 3 / enhanced_note 0 / json_card 0 / advanced_json_card 2`，并逐条打印 payload。
- **演变时间线（逐轮 store diff）**：`第1轮: +m1 ADD(simple_note)  +m2 ADD(simple_note)` … `第5轮: ~m4 UPDATE(advanced_json_card)  +m5 ADD(advanced_json_card)`，附每条目生命周期（创建轮 → 更新轮 → 现存/删除轮）。
- **居住地 UPDATE 轨迹**：`[m1|simple_note] {"key":"居住城市","text":"用户住在北京"} → {"key":"居住城市","text":"用户住在上海"}`。
- **过敏更正观察**：本次运行输出 `父亲-海鲜 1 / 父亲-花生 0 / 本人-花生 1 / 本人-海鲜 0 / 主体未标注 0`，判定 `✓ 更正后父亲（海鲜）与用户本人（花生）仍可区分，未发生合并失败`；每条记录附"归属字段依据"（程序只看 person/key/value/text/paragraph，不看 backstory——backstory 会合法复述更正事件，参与判定会误报）。若模型真把两人记录合并，此处改打 `⚠ 书 L237 失败模式`。
- **被覆盖旧值清单**：本次运行 2 条——覆盖前的完整 payload 整体入 history 并原样打印、不截断（main.ts:159 入档，main.ts:305 输出）：`第2轮 UPDATE m1（simple_note）旧值: {"key":"居住城市","text":"用户住在北京"}`；`第5轮 UPDATE m4（advanced_json_card）旧值: {"category":"健康信息","key":"父亲花生过敏","value":"用户父亲对花生过敏，订餐时需注意避免花生","backstory":"用户提醒以后订餐要注意其父亲的花生过敏情况","person":"父亲","relationship":"用户父亲","timestamp":""}`。合计 2 条旧值退出活跃记忆库，仅 history 留档可回查（L233）。
- **运行间波动是特性不是缺陷**：同一脚本的三次验证运行里，有一次模型把所有条目（含"父亲过敏"）都路由成了 simple_note，另两次正确走了 advanced_json_card——提示词里的路由规则（L108）不保证被遵守。

## 观察什么

- **居住地 UPDATE 轨迹**（t2）：北京→上海是否通过 UPDATE 正确覆盖，还是误 ADD 造成新旧并存、或 NOOP 漏提取。
- **t4/t5 换主体更正**（书 L237 的失败模式诱饵）：更正后"父亲-海鲜"与"本人-花生"是否仍能区分主体；advanced_json_card 的 `person/relationship` 是否被用上（运行间有波动，对照 L106 设计这些字段的目的）。
- **被覆盖旧值清单**：每一条 UPDATE/DELETE 都让旧值立刻退出活跃记忆库（只留在 history 审计档）。对照 Mem0 v3 追加式（L235-237）——写入时解决冲突的代价就是旧证据即刻消失，实验 3-2 L118 中订阅记录逐轮消失即此机理。
- **格式路由合规度**：涉及人物关系的事实是否真的走了 advanced_json_card（L108：关键人物用 Advanced、简单事实用 Simple）。
- **非法 JSON 行为**：模型偶发输出非 JSON 时，程序打印原文并按 NOOP 继续，轮次流程不中断。

## 学习到了什么

- **机制**：Mem0 早期流程把冲突判断放在写入时——LLM 每轮对比新事实与已有记忆，输出 ADD/UPDATE/DELETE/NOOP；查询时取到的是整理后的当前状态（L233）。本 demo 中 t2 一次 UPDATE 就把居住地更正到位、t5 一次 UPDATE 就完成换主体更正，查询侧无需再仲裁，这是该设计的收益。
- **权衡**：同一设计让旧证据即刻消失——t4 的"父亲花生过敏"在第 5 轮被 UPDATE 后只剩 history 里的一条留档，活跃库再也查不到。若模型误判（把补充当更正，或把两个人的经历合并），后续回答会一直沿用错误状态（L237）。v3 的答案是把冲突判断移到读取时：只 ADD、新旧并存、结合时间与来源判断——LoCoMo 71.4→91.6（L235）。代价是查询时要做更多读取侧整理。
- **边界**：①路由规则写进提示词不等于被执行——验证运行中有一次全部条目成了 simple_note，"父亲过敏"拿不到 person/relationship 字段，主体区分退化为原文字面（L106 设计 Advanced 字段正是为了减少这类混淆）。②启发式判定只能覆盖本脚本的说法：开发中第一版对整个 payload 做子串扫描，被 backstory 里复述更正事件的"花生"误导、误报了 L237 失败模式，最终改为只看归属字段——真实系统需要 L233 所说的"正确识别更正、时间变化与不同对象"，而这正是写入时方案的难点本身。③history 审计档是 Mem0 v2"保存更新依据，以便发现错误后回查"（L233）的最小实现，但它不参与查询——这恰是"写入时"与"读取时"的本质区别。
- **Pi 对照**：Pi 没有用户记忆系统，也不做逐条事实的 ADD/UPDATE——它把 AGENTS.md 类上下文文件当作知识库**整体注入**：`loadContextFileFromDir` 按固定文件名候选（AGENTS.override.md/AGENTS.md/CLAUDE.md…）读取整个文件（pi/packages/coding-agent/src/core/resource-loader.ts:214-233），`loadProjectContextFiles` 从全局目录到 cwd 逐级收集后原样返回全部内容（resource-loader.ts:269-303），冲突"解决"方式只是去重与 worktree 遮蔽，没有历史、没有覆盖。这正是书中"文件系统当知识库"范式（chapter3.md L544）的工程化：知识以整篇文件为单位被人机共同维护，靠版本控制而非 history 字段留档。差异在于：本 demo 处理的是逐条原子事实（可字段级 UPDATE），Pi 处理的是整篇文档（要么整篇换、要么人手改）；前者适合自动提取，后者适合人可审阅、可撤回的长期知识。
