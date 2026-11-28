# 05-error-recovery

故障分层恢复状态机：三段证据台账、调用指纹拦截无进展循环、退避遵循服务端提示、重入深度限制打断恢复链。

## 目标是什么

验证书中「故障与错误恢复」机制：恢复先问"上一步留下了什么证据"，把"请求已发出/远端已确认/结果已保存"三态分开记录作为恢复起点；按故障层次（API/工具/上下文/控制流）映射恢复动作；对"工具名＋规范化参数"算调用指纹拦截无进展循环，每条恢复路径独立失败计数再受全局预算约束；恢复逻辑重入用标记与深度限制打断，把确定性清理与需模型调用的辅助工作分开调度。

出处：`ai-agent-book/book/chapter5.md` §故障与错误恢复 L165-228 —— 三态分开记录 L169、故障层次表 L173-179、错误类型映射到恢复动作 L180、调用指纹＋路径失败计数＋全局预算 L184、结果缺失先查执行记录 L188、指数退避并遵循服务端等待提示 L192、工具错误作为结构化结果进上下文 L198、重试阈值与终止条件 L226、重入标记与递归深度限制 L228。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 **Node v26.4.0** 实测通过）。22.6–23.5 可加 `--experimental-strip-types`（未在本机实测），更早版本不支持直接运行。此口径与仓内 01-loop/03-rag/04-guardrails/04-idempotency 四份 README 逐一核对一致——均写「Node ≥ 23.6」（01-loop/README.md:9、03-rag/README.md:9、04-guardrails/README.md:9、04-idempotency/README.md:13，2026-11-28 grep 验证）。
- 无需本地 LLM 服务（本 demo 不调用模型）、无需网络。
- 无需安装任何依赖（只用 `node:crypto`，纯内存、不写任何文件、不用真实定时器）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/05-error-recovery
node main.ts
```

无可选参数：五个固定案例全自动顺序执行，虚拟时钟推进逻辑时间，墙钟秒级跑完（远小于 2 分钟）。退出码：自查全 PASS 为 0，任一 FAIL 为 1。重跑输出逐字节一致（已用 `diff` 验证两次运行）。

## 会得到什么结果

真实运行输出要点（`node main.ts` 实测摘录）：

- `[1] C1`：时间线 `[t+3ms][API] 429 rate_limited（Retry-After: 2s）→ …`，下一行 `恢复：指数退避 1000ms(attempt=1) → 读到服务端提示 → 覆盖为 backoff(2000ms, server Retry-After)`，然后 `[t+2003ms][API] retry #1 ok → 200 {task:"t-88"}`；台账 `requestSent ✓@t+0ms | remoteAcked ✓@t+3ms | resultSaved ✓@t+2003ms`。
- `[2] C2`：`search_flights({})` 返回结构化诊断 `{"error":"invalid_params","tool":"search_flights","missing":["city"],"allowed":["北京","上海"]}`，第二次调用 `search_flights({"city":"上海"}) → ok`；op=sf#1 的台账停在 `resultSaved ✗`，op=sf#2 三态齐。
- `[3] C3`：`requestSent ✓@t+0ms` → `remoteAcked ✓@t+40ms` → `✗ ConnectionReset`，台账快照 `resultSaved ✗`；恢复第一问"上一步留下了什么证据？"→ `先查执行记录 GET /status/job-9` → `{"state":"completed",...}` → `✔ submit 次数=1（无第二次提交）`。
- `[4] C4`：第 1/2 次调用 `fetch_exchange_rate({"from":"USD","to":"CNY"}) → {error:"timeout"}` 路径失败计数 1/3、2/3；`第 3 次同指纹调用被指纹闸门拦截（fp=sha256[:12]=6001fb7f95fc）—— 不执行`，随后 `路径失败计数 3/3 达阈值 → 终止该恢复路径` + 判定理由（无等待条件、外部状态未变、错误相同 → 无进展循环而非合理轮询）+ `升级给用户…全局预算 3/5`。
- `[5] C5`：`触发压缩钩子 [depth=0, inRecovery=true]` → 钩子内模型调用再次溢出失败 → `重入检查：inRecovery=true 且将进入 depth=1 ≥ 深度上限 1 → 打断重入链条` → `确定性清理（无需模型，立即执行）：12.4k → 9.8k ✓` → 辅助工作标记 `deferred，分配独立预算 auxBudget=0/2`。
- `[6] 恢复摘要表`：五案例 × （故障层｜恢复动作｜路径失败计数｜全局预算消耗｜最终结果），消耗为 `1/1/1/3/1`，C4 最大 `3/5`；随后一行预算口径说明（每案例=独立任务各配 5，合计 7 若共享同一 5 单位预算则超限——全局预算的用处正是在超限前叫停）。
- `[7] 自查`：规格 observable 逐条 6/6 PASS；结尾打印 `demo 完成`。

## 观察什么

- **C1 的退避分岔点**：本地指数序列给出 1000ms，服务端提示 2000ms——覆盖方向是"提示更长时听服务器的"（书 L192"遵循服务端的等待提示"）。对照 pi 要**分两层**看：**provider 层已实现书中机制**——`pi/packages/ai/src/utils/provider-retry.ts:61-77` `getRetryDelayMs` 先读 `retry-after-ms` 头（:62-66），再读标准 `Retry-After` 头并用 `Date.parse` 兜底解析 HTTP-date（:68-73），命中即覆盖指数退避；指数 `0.5 * 2**retryIndex` 封顶 8s 带抖动只作回退（:75-76），另有 `x-should-retry` 头决定该不该重试（:34-36）与服务端要求超 `maxRetryDelayMs` 即抛错的校验（:47-59）。它经 `retryProviderRequest` 重试循环接入（provider-retry.ts:115-140，:137 按算出的延迟睡眠），由 `api/anthropic-messages.ts:52`、`api/openai-responses.ts:23`、`api/openai-completions.ts:54`、`api/json-request.ts:5`、`api/google-shared.ts:27`、`api/azure-openai-responses.ts:9` 等适配器导入。**agent 层**的会话级退避才是纯指数：`pi/packages/ai/src/utils/retry.ts:191-195` `retryDelayMs` = `baseDelayMs * 2**(attempt-1)` 封顶 `maxAgentDelayMs`（`agent-session.ts:3950` 调用）——它不读响应头也无需读，单请求的 Retry-After 已在 provider 层消化。demo 的 C1 演的正是 provider 层那套"读头覆盖"行为，只是把两层捏在了同一个 Harness 里。
- **C2 诊断补全的边界**（书 L198）：demo 把 `city:"上海"` 说清了来源——取自任务事实、含义确定，所以程序补全并记录；如果 allowed 里两个城市都说得通，就应交模型重新生成，避免修复过程改变操作目标。demo 没演"含义不明确"分支，别把"程序补全"推广成"程序随便填"。
- **C3 分岔点取决于证据**：`remoteAcked ✓` 才走"先查 `/status`、恢复真实结果"；若 `requestSent ✓` 而 `remoteAcked ✗`（请求根本没到），恢复动作应是重发——demo 只演了前者，后者的幂等细节归 04-idempotency demo。
- **C4 拦截时机与判定依据**：第 3 次重复调用在**执行前**被指纹闸门拦下（时间线上它没有 latency、不产生新的 `{error:"timeout"}`），但拦截决策本身计入全局预算（3/5）；判"无进展循环"而非"合理轮询"的依据是计数之外的三件事——无等待条件、外部状态未变、错误相同（书 L184）。只看计数会把合法轮询误杀。
- **全局预算的两种口径**：demo 里每个案例是独立任务、各配预算 5（合计消耗 7）；若五案例共享一个 5 单位预算，C3 结束时就已 3/5，C4 会被更早掐断。两种口径都是"以全局预算约束整个任务"（L184/L228）的合法读法，差别在"任务"的边界画在哪。
- **C5 深度上限的语义**：`DEPTH_LIMIT=1` 表示恢复链最多 1 层——重入请求（将处于 depth=1）在进入前被拒，所以打断发生在"试图进入深度 1"的时刻，且被拒的重入不计路径失败；清理由（无需模型）立即执行，需模型的辅助工作转 deferred 并分独立预算（L228"把错误清理与需要模型调用的辅助工作分开调度"）。
- **阈值 3 是演示值**：书 L226 强调"重试阈值应从生产中的恢复分布确定"——绝大多数暂时故障在前几次尝试内恢复，就应在成功率趋零的拐点停手，别学 demo 拍脑袋。

## 学习到了什么

**机制**：恢复状态机的入口不是"重试"而是"取证"——三态台账（L169）回答"上一步留下了什么证据"，证据组合决定动作：三态齐→无事可做；`remoteAcked` 而缺 `resultSaved`→先查执行记录恢复真实结果（C3，L188）；有结构化诊断→按诊断修正输入（C2，L198）；可重试错误→退避重试且优先听服务端提示（C1，L192）。计数与预算负责止损：路径失败计数达阈值→终止该路径并升级（C4，L226）；恢复逻辑自身重入→`inRecovery` 标记+深度上限打断，把无需模型的清理与需模型的辅助工作分开调度（C5，L228）。故障层次表（L173-179）把这五类动作各归其位：API 层退避、工具层改输入、上下文层恢复真实记录、控制流层计数与限深。

**权衡**：① 指数退避（本地节奏）与服务端提示（远端权威）冲突时听谁的——书选后者；代价是恢复路径要解析响应头。pi 的答案是分层消化：provider 层（`provider-retry.ts:61-77`）读头覆盖，agent 层退避（`retry.ts:191-195`）才得以保持纯指数——不是"谁没做"，是职责分工。② 结构化诊断越多模型修得越准，但"程序侧补全"只在含义确定时安全（L198），否则修复会悄悄改变操作目标。③ 指纹拦截防无进展循环，但相同调用也可能是合理轮询（L184）——阈值判据简单可靠、误杀轮询，加上等待条件/外部状态/时长判断更准、实现更重。④ 深度上限越小越防失控递归，但会拦掉本来能自愈的重入——所以被拦的辅助工作不是丢掉，而是 deferred+独立预算。

**边界**：demo 是同进程确定性剧本，台账在内存里——真实系统的台账必须先于请求落盘（断线恰恰发生在进程之间）；C3 的"/status 查到已完成"是剧本内定死的，真实查询可能返回"执行状态未知"（L188 下一句：明确记录未知状态，按幂等与状态查询机制处理）；指纹只覆盖"参数完全相同"的重复，参数漂移的循环（如每次换个无关字段）需要更强的进展检测；全局预算单位是"恢复动作次数"，没建模费用/时间维度（L228 提到任务还应有全局迭代、时间与费用上限）。

**Pi 对照**：① 错误进上下文的结构化形态——`pi/packages/agent/src/agent-loop.ts:915` `createErrorToolResult` 把错误包成带 text content 的 `AgentToolResult` 回填上下文，即书 L198 的实现基底；demo 的 C2 诊断（error/missing/allowed）比 pi 的纯文本错误多了引导字段，`pi/packages/coding-agent/src/core/tools/bash.ts:55-64` 的 `bashOutputSchema`（exit_code/wall_time_seconds/truncated）是折中形态：结构化、可定位，但不含"允许的取值"。② 调用-结果配对——`pi/packages/agent/src/agent-loop.ts:716-724`：abort 后跳过工具准备与 hooks，但调用者仍会记录一条错误结果（注释 "callers still record this result, so no call is left without one"，#9986）——上下文完整性的工业兜底；demo 的 C3 处理的是配对缺失的另一面：结果没存下来时先查执行记录补真值，pi 的做法是保证"永远有占位结果可配对"。③ 退避与重试预算——`pi/packages/coding-agent/src/core/agent-session.ts:3936-3961` `_prepareRetry`：`_retryAttempt` 计数、超过 `maxRetries` 即放弃、`retryDelayMs` 指数退避（`pi/packages/ai/src/utils/retry.ts:191-195`，agent 层；单请求的 `Retry-After` 覆盖由 provider 层 `pi/packages/ai/src/utils/provider-retry.ts:61-77` 负责，见「观察什么」C1 条）、发 `auto_retry_start` 事件并 `_omitRecoveryAttempt`（失败尝试保留在原始历史、从模型投影中隐去）——对应书的"路径失败计数+上限+告知恢复进展"（L184/L192/L194），回归测试 `pi/packages/coding-agent/test/suite/regressions/3317-network-connection-lost-retry.test.ts:16-30` 验证 `retry:{maxRetries:3}` 下事件序列。与 demo 的差异：pi 的计数是会话级单一路径（只有主循环一个 `_retryAttempt`），书要求"每条恢复路径独立计数、再以全局预算约束整个任务"；且我 grep 了 `agent-loop.ts` 全文无 retry/backoff 命中——重试编排不在 agent-loop 核心循环里，而是分在 provider 层（`provider-retry.ts`，管单请求）与 agent-session（管会话级重试预算）；demo 展示的路径级失败计数、全局预算与重入深度限制，在我核对过的 pi 行号范围内没有一一对应物。
