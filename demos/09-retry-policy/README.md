# 09-retry-policy —— 不可重试错误后反复调用：Prompt 提醒 vs 程序重试/熔断（实验 9-6）

## 30 秒版本

**一句话定理**：错误类型能精确判定时，约束写进程序而非提示词。

```mermaid
flowchart LR
    E["工具返回错误 {code,retryable,hint}"] --> J{"retryable?"}
    J -->|"是"| B["harness 指数退避重试"]
    J -->|"否"| F["熔断：同参重复调用被拦截"]
    B --> S["重试成功：模型只见 OK"]
    B --> T["超预算：终止"]
    F --> H["提示修正参数或转人工"]
```

**开始前你需要知道的 3 件事**

- 控制层更新=工具路由、重试、熔断；稳定可验证的操作优先转成程序（chapter9.md L188-190）。
- 上线前要过失败轨迹重放 + 旧任务回归，通过后再切换（chapter9.md L211）。
- 实验 9-6 比较同一条约束的两种修复：Prompt 提醒 vs 程序重试（chapter9.md L221-225）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行（v26.4.0 实测）；v22.6–v22.17 需加 `--experimental-strip-types`。只用内置模块与全局 fetch，零 npm 依赖。
- 本地 LLM 服务：OpenAI 兼容 `http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（常量在 `main.ts` 顶部，非流式）。启动方式按实验环境为准，可用 curl POST `/chat/completions` 探活。
- 服务不可达走规格指定的确定性回退：自动切换 `--replay` 语义，照常退出 0 并注明数字来源。
- 退款后端是 `tool.ts` 进程内模拟：无子进程、无网络、无随机数——瞬态故障由种子哈希决定。

## 后做什么

```bash
node main.ts            # 现场：单配置受预算门限约束，超限自动降级回放
node main.ts --replay   # 全确定性：基线/指令修复=预录轨迹重放，程序修复=策略模拟器
```

- 预算门限：① 必跑现场 → ② t<40s 才现场 → ③ t<55s 才现场；85s 硬预算兜底转全量回放。被降级配置逐项标注"数字来源"，混合来源时对比表提示横向对比仅供参考。
- 产物写 demo 目录 `out/`：`report.json` 与三份 `trajectories-*.jsonl`。预录轨迹在 `replay/`（回放用 `tool.ts` 真实后端逐条重执行，数字确定一致）。

## 会得到什么结果

```text
# node main.ts --replay 输出要点（确定性，可复现）；「← [x]」为本 README 标注
[1] ① 基线：F1 EPARAMS→同参重复×2 ✗｜F2 同参重复×1 ✗｜F3 ETIMEDOUT 后放弃 ✗
    T1 重试一次成功 ✓｜T2 两次超时放弃 ✗｜R1/R2 ✓
    小计 3/7｜同参重复 3 次｜瞬态恢复 1/3                           ← [a]
[2] ② 指令修复（同规则进 system prompt：ETIMEDOUT 最多重试 2 次；
    EPARAMS/EFROZEN 禁止同参重试）：F1 仍同参重复 1 次
    F3 未按规则重试直接放弃 ✗
    小计 6/7｜同参重复 1 次｜瞬态恢复 2/3                           ← [b]
[3] ③ 程序修复（harness 包装工具）：F1/F2 变为 EPARAMS→熔断拦截→OK→OK
    F3/T1/T2 模型侧只见 OK[harness自动重试2/1/2]，退避对模型无感知  ← [c]
    小计 7/7（回归 2/2）｜同参重复触达 0 次｜熔断拦截 2 次｜恢复 3/3 ← [d]
[4] 对比表：三行数字来源=回放/回放/策略模拟器；结论行复述书 L223；demo 完成
[5] 现场默认运行三次实测：基线 5/7、6/7、4/7 逐次漂移；强模型现场
    读得懂 {code:"EPARAMS",retryable:false}，无同参重复，改以
    "放弃/转人工"失败——原始失败形态由回放复现，数字来源逐项标注    ← [e]
```

数字稳定性：回放通路确定性，重跑数字一致。现场成功率依赖模型表现，看趋势；同参重复的原始形态保存在 `replay/baseline.jsonl`。

## 观察什么

- 看输出 [a]：基线的浪费是"同参重复触达工具"3 次。它与"熔断拦截"是两个数——前者是书里要消灭的浪费，后者是熔断在工作的证据。
- 看输出 [b]：同一规则进提示词，F1 仍违规、F3 未按规则重试——遵循逐次不稳定（chapter9.md L223"减少模型反复理解提示的负担"）。
- 看输出 [c]：退避重试对模型无感知，system prompt 与基线完全相同——行为由代码保证恒定，这是"写入程序"的直接收益。
- 看输出 [d]：回归集 2/2 通过才允许下结论"未破坏原本正确的行为"（chapter9.md L211）。
- 看输出 [e]：现场与回放混合时数字来源逐项标注——书中要求失败轨迹重放而非凭记忆复述失败；要同源对比就用 `--replay`。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 错误分类 | {code,retryable,hint} 显式对象 | isRetryableAssistantError 按错误文本分类（retry.ts:315-320） | 都是程序分支；demo 面向工具错误 |
| 退避重试 | harness 指数退避 40/80ms | RetryPolicy+retryDelayMs 指数退避、60s 封顶（retry.ts:179-195、:191-195） | demo 压缩延时便于演示 |
| 不可重试处置 | 同参熔断拦截 + hint | 立即返回、不做重复调用（retry.ts:254-304、:279-283） | Pi 无工具层重试/熔断（核查未发现） |
| 作用层 | 工具包装层 | agent 轮次与 provider 层（agent-session.ts:3883-3887、:3936-3958；provider-retry.ts:61-77、:115） | Pi 程序化重试只覆盖 LLM 调用 |
| 发布门槛 | 策略先过重放集+回归集才计分 | reload 立即生效（slash-commands.ts:42；interactive-mode.ts:6709-6724、:6762） | Pi 无灰度/验证发布机制 |
| 版本对账 | 无 | update(source?) 只做版本对账后重装（package-manager.ts:160-176、:1193-1252） | 组件更新不等于经验发布流水线 |

边界：熔断只拦"与上次被拒完全相同"的参数，改 1 元即绕过——真实系统需按业务幂等键熔断（见 04-idempotency）。EFROZEN 路径已实现但默认集无冻结订单。上下文溢出在 Pi 单列检测（overflow.ts），交 compaction 不走重试。程序修复覆盖面窄：只对已能精确判定的错误类型有效，新错误形态仍要模型先探索，稳定后再固化成程序（chapter9.md L188）。

出处：书 `chapter9.md` L188-190、L211、L217、L221-225（L223）、L309-356、L375-384；Pi `pi/packages/ai/src/utils/retry.ts:179-195、:191-195、:254-304、:279-283、:315-320`、`pi/packages/coding-agent/src/core/agent-session.ts:3883-3887、:3936-3958`、`pi/packages/ai/src/utils/provider-retry.ts:61-77、:115`、`pi/packages/ai/src/utils/overflow.ts`、`pi/packages/coding-agent/src/core/package-manager.ts:160-176、:1193-1252`、`pi/packages/coding-agent/src/core/slash-commands.ts:42`、`pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts:6709-6724、:6762`。
