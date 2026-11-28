# 03-executable-memory —— User as Code：事实日志 → 类型化状态 → 纯函数计算

## 目标是什么

验证第 3 章「进阶知识表示形态：可执行代码」（`ai-agent-book/book/chapter3.md` L120-199）的 **User as Code** 机制：把用户事实先追加进日志，再从日志按序折叠重建带类型的 Python dataclass 等价物（书 L126 两阶段流程），聚合统计、冲突检查、约束检查写成纯函数，让「同一组事实得到可复现、可测试的结果」（书 L124）。

- 状态定义对齐书 L130-158：`PassportInfo{number,country,expiryDate}`、`Trip{destination,departureDate,isInternational}`、`UserState{passport,trips}`，另加冲突检查用的 `HealthProfile{currentMedications,allergies}`。
- 三个纯函数对齐书 L160-168（聚合）、L170-182（冲突）、L184-199（约束）。

## 先做什么

- **Node ≥ 23.6**（type stripping 自 v23.6.0 / v22.18.0 起默认启用，`node` 可直接运行 `.ts`；22.6–23.5 需加 `node --experimental-strip-types main.ts`；本 demo 在 Node v26.4.0 实测通过。版本边界依据 nodejs.org TypeScript API 文档，与 01-loop/README.md 一致）。零依赖，无需 `npm install`。
- **不需要本地 LLM 服务**（needsLLM=false）：本 demo 全确定性、无任何网络调用。「对话 → 事实日志」的 LLM 提取属 03-memory 的职责，这里的事实日志是内置脚本数据（8 条 `Fact[]`，内容复刻书例）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/03-executable-memory
node main.ts
```

无参数、无选项，单次运行约 0.1 秒自动跑完。

## 会得到什么结果

一次真实运行（`node main.ts`）的输出要点：

- `[1]` 逐行打印 8 条事实日志，每条含 `seq / type / payload / source / at`，如 `#1 passport_set {"number":"AB1234567","country":"US","expiryDate":"2025-02-18"} source=对话轮次 3`（书 L126：日志保留来源与变化过程）。
- `[2]` checkpoint 重建的状态摘要：`passport: AB1234567 (US) 有效期至 2025-02-18`，`trips(3): Tokyo(2025-01-15, 国际) Paris(2025-06-10, 国际) Chicago(2025-03-20, 国内)`，`health: 用药 2 种 / 过敏 2 项`，末尾附 `UserState` JSON。
- `[3]` `2025 年国际行程数 = 2`（书 L167 `count == 2`；Chicago 国内行程被过滤）。
- `[4]` 冲突检查恰好命中 1 对：`(用药 Amoxicillin [penicillin] × 过敏 Penicillin [penicillin]) → 送入处理队列`（书 L182）。
- `[5]` `alerts = [(Tokyo, 34), (Paris, -112)]`（书 L199：东京出发时护照只剩 34 天，巴黎出发那天已过期）。
- `[6]` 追加 `#9 passport_renewed {"expiryDate":"2026-05-01"}` → 重新 checkpoint → `alerts = []`，并重算打印东京剩 471 天、巴黎剩 325 天（均 ≥180 → 通过，即书 L199「换发护照后用新日期重新计算」）。
- `[7]` 可复现性：同一日志两次 checkpoint 深比较，基线（8 条）与追加后（9 条）均 `✓`。
- 断言区 5 项全部 `✓`，最后一行打印 `demo 完成`。任何断言失败会打印 ✗ 并以退出码 1 结束。

## 观察什么

- **count == 2**：3 条行程只统计出 2 条国际——盯住 `isInternational` 过滤（书 L165）。
- **冲突队列含且仅含** Amoxicillin×Penicillin 这一对同类 `drugClass` 配对：用药×过敏共 4 个组合，其余 3 个 drugClass 不同不入队（书 L177 的相等判据）。
- **alerts = [(Tokyo, 34), (Paris, -112)]**：`-112` 是负数——书 L191 用 `expiry - departure` 直接相减，过期在数值上自然体现；巴黎同样满足 `days < required_days`（L192）所以仍在告警列表里。
- **换发后清空**：日志追加 `passport_renewed`（后者覆盖前者），同一组行程用新日期重算，两项告警同时消失——观察「状态被日志派生，计算是纯函数」带来的可重算性。
- **两次 checkpoint 深比较相等**：折叠无随机、无时钟、无环境依赖，这是书 L124「可复现、可测试」的直接体现。可自行对比：往日志里随机插入一条事实或调换顺序，看哪些输出变化（passport 类覆盖 vs 追加类累加）。

## 学习到了什么

**机制**：UaC 两阶段流程（书 L126）——①LLM 提取的事实以 `Fact{seq,type,payload,source,at}` 追加进 append-only 日志；②checkpoint 按序折叠：passport 类事实后者覆盖前者（体现「变化过程」），trip/medication/allergy 追加（体现「来源可追溯」）。模型只负责语义理解（提取），程序负责定义清楚的计算（书 L122、L124），日期比较、集合比对这类规则不靠模型心算。

**权衡**：日志 + 派生状态的代价是每次读要重折叠（demo 每次断言都重跑 checkpoint）；收益是可回溯（source/at 在日志里）、可复现（两次折叠深比较相等）、可重算（换护照重跑纯函数即可）。对照书中四种存储格式：Enhanced Notes 用完整段落保留事实及其背景（chapter3.md L102），Simple Notes 是单条简短事实、拆分过细反而丢失关系（chapter3.md L100）；UaC 保留「是什么 + 从哪来」，把「下一步怎么办」交给类型化代码。

**边界**：
- 内置日志 8 条中第 4 条（Chicago 国内行程）是规格「8 条」要求下的补充数据，用于展示聚合/约束的 `isInternational` 过滤，不影响书例任何数值；书 L151-157 的状态只有护照 + 两趟国际行程。
- `HealthProfile` 并入同一日志由 checkpoint 一并重建，属 demo 扩展：书 L170-182 只给出字段集合用法，未规定其存储位置。
- 日期用 `"YYYY-MM-DD"` 字符串 + `Date.parse`（UTC 零点）求天数差，与书 Python `date` 相减语义一致且无时区/夏令时干扰。

**Pi 对照**：Pi 没有任何记忆状态层——`pi/packages/coding-agent/src/core/resource-loader.ts:214-233`（`loadContextFileFromDir`）与 `resource-loader.ts:269-303`（`loadProjectContextFiles`）做的只是把 `AGENTS.md`/`CLAUDE.md` 等上下文文件按祖先目录顺序读出来注入系统提示，没有事实日志、没有折叠、没有类型化状态、没有纯函数计算。工业 UaC（书脚注 [^uac]，Li, Bojie 2026）的日志由 LLM 从对话提取（03-memory 的职责），本 demo 只验证「日志 → 状态 → 计算」这确定性后半程；Pi 与本 demo 的共同点是「注入给模型的上下文都来自确定性文件/代码读取」，差异是 Pi 注入原文，UaC 注入派生状态的计算结果。
