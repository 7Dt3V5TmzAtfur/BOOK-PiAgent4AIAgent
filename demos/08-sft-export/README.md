# 08-sft-export —— 会话 JSONL 活跃分支重建并导出 SFT 训练样本

## 30 秒版本

**一句话定理**：会话 JSONL 是树不是列表——叶子选定，活跃分支随之确定。

```mermaid
flowchart TB
    A["读入 11 行会话 JSONL"] --> B["末条 entry 定为叶子 e9"]
    B --> C["沿 parentId 回溯到根，再反转"]
    C --> D["e4：兄弟分支消息，排除"]
    C --> E["e6：非 message entry，排除"]
    C --> F["活跃路径 8 条 message entry"]
    F --> G["投影成 OpenAI messages 样本"]
    G --> H["tool_call_id 配对检查"]
    H --> I["写出 sft.jsonl"]
```

**开始前你需要知道的 3 件事**

- SFT 数据合成管线：生产案例→任务模板→合成实例→多条候选轨迹→任务与轨迹验证→训练数据（chapter8.md L372）。
- 一条工具调用示范包含用户查询、工具定义和期望调用（chapter8.md L52）。
- 失败分支可改造成偏好对或恢复任务，不必丢弃（chapter8.md L376）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行（v26.4.0 实测）。v22.6–v22.17 加 `--experimental-strip-types`，更早需手工去类型转 `.mjs`。无构建步骤。
- 无需本地 LLM 服务：零网络、零随机、零时间依赖，fixture 时间戳全部固定。
- 夹具 `fixture/session.jsonl` 共 11 行：1 条 session 头（version=3）+ 10 条 entry。分叉：分支 A 收尾 e4、活跃分支 B，另有非 message 干扰项 e6（model_change）。

## 后做什么

```bash
cd agent-lab/demos/08-sft-export
node main.ts
```

无参数。运行后在 demo 目录写出 `sft.jsonl`（一行一个样本）。

## 会得到什么结果

真实运行（exit 0）输出要点，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
[1] 11 行 = 1 session 头（version=3）+ 10 条 entry
[2] leaf=e9 (last entry in file)
    active path: 9/10 entries (session header root + 8 entries)
    e0→e1→e2→e3→e5→e7→e8→e9                                            ← [a]
    排除 e4 (message on sibling branch, off leaf path)
       与 e6 (non-message entry: model_change)                          ← [b]
[3] messages：system→user→assistant(tool_calls)→tool→user
    →assistant(tool_calls)→tool→assistant
    角色计数 system=1 user=2 assistant=3 tool=2                        ← [c]
[4] tool pairing check: PASS (call_1, call_2)                         ← [d]
[5] 分支 A 收尾（e4 "ORDER-1001 已发货。"）未出现在样本中：PASS         ← [e]
[6] wrote sft.jsonl: 1 sample (8 messages) / demo 完成                ← [f]
```

数字稳定性：纯本地确定性输出，数字逐次可复现。`sft.jsonl` 实测恰 1 行、8 条消息。

## 观察什么

- 看输出 [a]：叶子取文件最后一条 entry，与 pi 默认一致。改 e9 的 parentId 指回 e4 再跑，ORDER-2002 轮次整体消失（chapter8.md L372）。
- 看输出 [b]：两类排除各管一件事。e4 是数据取舍（兄弟分支），e6 是投影边界——pi 由 getSessionContextSettings 读 model_change 恢复当前模型，进运行时状态而非消息（session-manager.ts:418-433）。
- 看输出 [c]：assistant 纯工具调用时 content 为 null，末条纯文本回复省略 tool_calls。上下文与监督目标由此可分（chapter8.md L54）。
- 看输出 [d]：每条 role:"tool" 的 tool_call_id 必须命中更早未配对的 tool_call。把 e8 改成 call_9 再跑，退出码 1 拒绝导出——孤儿结果教模型凭空拿结果。
- 看输出 [e]：活跃分支选择是"候选轨迹→验证→训练数据"的最简编码。被弃分支仍留在文件里，可审计、可回收（chapter8.md L376）。
- 看输出 [f]：10 条 entry 仅 8 条进样本，扣除排除的 2 条后计数闭合（10−8=2）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 树回溯 | 叶子=末条 entry，回溯后反转 | buildSessionPath 同式，leafId 可落兄弟分支（:390-416） | 演示最简默认叶子 |
| 投影范围 | 只保留 message，e6 记排除清单 | sessionEntryToContextMessages 转四类 entry（:439-466） | 夹具只有 model_change，不在投影清单 |
| 容错 | 未知 role 直接退出码 1 | session 文件不做校验解析，null content 容错（:442-450） | 工业实现须宽容旧版与手改文件 |
| 头部协议 | version=3 照抄 | SessionHeader 与 CURRENT_SESSION_VERSION=3（:43-50、:41） | 协议对齐保证样本可溯源 |

边界：pi 投影细分 message（:440-451）、custom_message（:453-457）、branch_summary（:458-460）、compaction（:461-464），未识别类型落 `return []`（:465）；回溯另有 compaction-aware 版本，按 firstKeptEntryId 保留压缩后仍需的 entry（:468 起）。夹具换成含这些 entry 的真实会话时，"只留 message"会与 pi 投影不同。SFT 只学被标为示范的 token（chapter8.md L50-52、L54）；本 demo 产出顺利轨迹样本，不是偏好对数据。

出处：chapter8.md L50-52、L54、L372、L376；Pi `pi/packages/coding-agent/src/core/session-manager.ts`——:41（CURRENT_SESSION_VERSION=3）、:43-50（SessionHeader）、:57-182（SessionEntryBase 与各 entry 类型接口）、:390-416（buildSessionPath）、:418-433（getSessionContextSettings）、:439-466（sessionEntryToContextMessages 投影）、:442-450（无校验解析声明与 null content 容错）、:453-464（custom_message/branch_summary/compaction 三类分支）、:465（return []）、:468（buildContextEntries）、:546（buildSessionProjection 自由函数；SessionManager 方法版 :1515）。
