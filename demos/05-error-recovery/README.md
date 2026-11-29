# 05-error-recovery —— 故障分层恢复状态机：取证、指纹、退避、限深

## 30 秒版本

**定理**：恢复先取证再行动——台账定动作，计数与预算止损，重入限深。

```mermaid
stateDiagram-v2
    [*] --> E1: 故障发生
    state "取证：读三态台账" as E1
    state "查执行记录，恢复真实结果" as E2
    state "按结构化诊断修正输入" as E3
    state "退避重试，听服务端提示" as E4
    state "同指纹第 3 次：闸门拦截" as E5
    state "计数 3/3：终止并升级" as E6
    state "重入限深：清理立即，辅助 deferred" as E7
    state "完成" as OK
    E1 --> E2: remoteAcked 且缺 resultSaved
    E1 --> E3: 有结构化诊断
    E1 --> E4: 可重试错误
    E1 --> E7: 恢复逻辑自身重入
    E4 --> E1: 再次失败
    E4 --> E5: 同指纹重复调用
    E5 --> E6: 路径失败计数达阈值
    E4 --> OK: 成功
    E2 --> OK
    E3 --> OK
    E7 --> OK
    E6 --> [*]
```

**开始前你需要知道的 3 件事**

- 恢复起点是"上一步留下了什么证据"：三态分开记录（chapter5.md L169）。
- 故障按层次（API/工具/上下文/控制流）映射恢复动作（chapter5.md L173-179）。
- 调用指纹拦截无进展循环；路径独立计数，再受全局预算约束（chapter5.md L184）。

## 先做什么

- **Node ≥ 23.6**（本 demo 在 v26.4.0 实测）；22.6–23.5 加 `--experimental-strip-types`。
- 无需 LLM、无需网络、零依赖：只用 `node:crypto`，纯内存、不写任何文件、不用真实定时器。

## 后做什么

```bash
cd agent-lab/demos/05-error-recovery && node main.ts
```

- 五个固定案例全自动顺序执行，虚拟时钟推进逻辑时间，秒级跑完；无可选参数。
- 退出码：自查全 PASS 为 0，任一 FAIL 为 1；重跑输出逐字节一致。

## 会得到什么结果

```text
# 输出要点节选（实测摘录，退出码 0；「← [x]」为本 README 标注，非 demo 输出）
[1] C1：429 rate_limited（Retry-After: 2s）→ 指数退避 1000ms(attempt=1) → 读到服务端提示
    → 覆盖为 backoff(2000ms, server Retry-After) → retry #1 ok → 200              ← [a]
    台账 requestSent ✓ | remoteAcked ✓ | resultSaved ✓
[2] C2：search_flights({}) → 诊断 {"error":"invalid_params","missing":["city"]}    ← [b]
    第二次 search_flights({"city":"上海"}) → ok；op=sf#1 台账停在 resultSaved ✗
[3] C3：remoteAcked ✓ → resultSaved ✗ → 先查执行记录 GET /status/job-9
    → state:"completed" → ✔ submit 次数=1（无第二次提交）                          ← [c]
[4] C4：fetch_exchange_rate timeout ×2（路径计数 1/3、2/3）→ 第 3 次同指纹被闸门拦截
    fp=sha256[:12]=6001fb7f95fc——不执行                                           ← [d]
    → 计数 3/3 达阈值 → 终止该恢复路径 + 升级给用户 + 全局预算 3/5                  ← [e]
[5] C5：压缩钩子内模型调用再溢出 → inRecovery=true 且将进入 depth=1 ≥ 上限 → 打断重入
    → 确定性清理 12.4k→9.8k ✓；辅助工作 deferred，独立预算 auxBudget=0/2            ← [f]
[6] 摘要表：五案例预算消耗 1/1/1/3/1（C4 最大 3/5）+ 一行预算口径说明               ← [g]
[7] 自查 6/6 PASS；demo 完成
```

数字稳定性：确定性剧本，重跑逐字节一致；指纹值是规范化参数的 sha256 前缀，固定不变。

## 观察什么

- 看输出 [a]：本地序列给 1000ms，服务端 Retry-After 是 2000ms，覆盖方向为"提示更长听服务器的"（chapter5.md L192）。Pi 在 provider 层读头覆盖、agent 层保持纯指数（见下表）。
- 看输出 [b]：诊断含 missing 与 allowed 取值。补全"上海"是因为取自任务事实、含义确定；两可时应交模型重生成，别推广成"程序随便填"（chapter5.md L198）。
- 看输出 [c]：分岔取决于证据——remoteAcked 才查 /status 恢复真实结果；若只 requestSent 则应重发，幂等细节归 04-idempotency demo（chapter5.md L188）。
- 看输出 [d][e]：第 3 次同指纹调用在执行前被拦（时间线上无 latency），拦截决策仍计入全局预算。判"无进展循环"而非"合理轮询"的依据：无等待条件、外部状态未变、错误相同（chapter5.md L184）。
- 看输出 [e]：阈值 3 是演示值。书要求重试阈值从生产的恢复分布确定，在成功率趋零的拐点停手（chapter5.md L226）。
- 看输出 [f]：DEPTH_LIMIT=1 表示重入请求在进入 depth=1 前被拒，被拒不计路径失败；清理立即执行，需模型的辅助工作转 deferred（chapter5.md L228）。
- 看输出 [g]：每案例独立配预算 5，合计消耗 7；若五案例共享一个 5，C3 后就已 3/5。"任务"边界画在哪，决定预算口径（chapter5.md L184/L228）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 退避听服务端 | 本地 1000ms 被 Retry-After 2000ms 覆盖 | provider-retry.ts:61-77 先读 retry-after-ms 再读 Retry-After 头（:62-66、:68-73），命中即覆盖；指数仅回退（:75-76）；重试循环 provider-retry.ts:115-140（:137 睡眠） | 单请求提示在 provider 层消化，agent 层无需读头 |
| 会话级重试 | 路径计数 3/3 终止并升级，全局预算 3/5 | agent-session.ts:3936-3961 _prepareRetry：计数、maxRetries、auto_retry_start、失败尝试隐出模型投影；延迟用 retry.ts:191-195 纯指数 | pi 是会话级单一路径；书要求每路径独立计数+全局预算，pi 无一一对应物 |
| 错误进上下文 | C2 结构化诊断（error/missing/allowed） | agent-loop.ts:915 createErrorToolResult 回填文本错误；bash.ts:55-64 bashOutputSchema 是折中结构化 | demo 诊断多引导字段，Pi 面向通用续跑 |
| 调用-结果配对 | C3 结果缺失先查执行记录补真值 | agent-loop.ts:716-724 abort 后仍记录错误结果，调用永不错配结果（#9986） | Pi 保证占位结果，demo 恢复真值；同一完整性目标的两侧 |
| 重入与清理 | inRecovery+深度上限打断，辅助 deferred | 已核对范围内无直接对应物 | demo 落实书 L228"清理与辅助分开调度" |

边界：台账在内存、剧本内定死（真实台账须先于请求落盘）；指纹只覆盖参数完全相同的重复，参数漂移的循环需更强的进展检测；预算单位是"恢复动作次数"，未建模费用与时间（chapter5.md L228）。

出处：书 `chapter5.md` L165-228（L169、L173-179、L180、L184、L188、L192、L194、L198、L226、L228）；Pi `pi/packages/ai/src/utils/provider-retry.ts:34-36、:47-59、:61-77（:62-66、:68-73、:75-76）、:115-140（:137）`、`pi/packages/ai/src/utils/retry.ts:191-195`、`pi/packages/coding-agent/src/core/agent-session.ts:3936-3961（:3950）`、适配器导入 `anthropic-messages.ts:52、openai-responses.ts:23、openai-completions.ts:54、json-request.ts:5、google-shared.ts:27、azure-openai-responses.ts:9`、`pi/packages/agent/src/agent-loop.ts:716-724、:915`、`bash.ts:55-64`、回归测试 `3317-network-connection-lost-retry.test.ts:16-30`。
