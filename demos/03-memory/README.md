# 03-memory —— 记忆四格式 × 写入时冲突操作集

## 30 秒版本

**一句话定理**：冲突在写入时解决——每条新事实先判增改删，查询拿到的永远是干净现状。

```mermaid
flowchart TB
    N["本轮对话的新事实"] --> C{"与记忆库逐条对比"}
    C -->|"新信息"| ADD["ADD 建新条目"]
    C -->|"已有但变化"| UPD["UPDATE 覆盖旧值"]
    C -->|"事实失效"| DEL["DELETE 标记删除"]
    C -->|"无关"| NOOP["NOOP 跳过"]
    ADD --> R{"按内容选存储格式"}
    R -->|"简单事实"| S["simple_note"]
    R -->|"关键人物"| A["advanced_json_card"]
    UPD --> H["旧值整体入 history 审计档"]
```

**开始前你需要知道的 3 件事**

- Mem0 式操作集：LLM 逐轮对新事实输出 ADD/UPDATE/DELETE/NOOP（chapter3.md L229-237）。
- 四种存储格式与路由：简单事实用 Simple，关键人物用 Advanced（chapter3.md L100-108）。
- 实验 3-2 的教训：写入时覆盖让订阅记录逐轮消失（chapter3.md L116-118）。

## 先做什么

- Node ≥ 23.6：类型剥离默认启用，`node` 直接运行 `.ts`。实测 Node v26.4.0。
- 本地 OpenAI 兼容 LLM：`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`。常量在 main.ts 顶部，环境不同就改那三行。
- 本 demo 无确定性回退。LLM 不可用时报错并以非 0 退出。返回非法 JSON 时打印原文、按 NOOP 走完流程。

## 后做什么

```bash
node main.ts
```

- 无命令行参数。每次运行重置 `sandbox/memory.json`，从空库开始，保证可复现。
- 每轮落盘一次，结束后可打开该文件查看 history 与删除标记。全程约 1 分钟（5 次 LLM 调用）。

## 会得到什么结果

一次真实运行（exit 0）的输出节选，数字取自已核对记载；行尾标注在下一节逐条解释。

```text
第1轮: +m1 ADD(simple_note)  +m2 ADD(simple_note)
第2轮: ~m1 UPDATE(simple_note)                                        ← [a]
       旧值: {"key":"居住城市","text":"用户住在北京"}
第3轮: +m3 ADD(simple_note)
第4轮: +m4 ADD(advanced_json_card)  key=父亲花生过敏  person=父亲      ← [b]
第5轮: ~m4 UPDATE(advanced_json_card)  +m5 ADD(advanced_json_card)
       旧值: {"category":"健康信息","key":"父亲花生过敏",…,"person":"父亲",…}   ← [c]
居住地轨迹: [m1|simple_note] 用户住在北京 → 用户住在上海                ← [d]
格式计数: simple_note 3 / enhanced_note 0 / json_card 0 / advanced_json_card 2
过敏判定: 父亲-海鲜 1 / 父亲-花生 0 / 本人-花生 1 / 本人-海鲜 0 / 主体未标注 0   ← [e]
          ✓ 更正后父亲（海鲜）与用户本人（花生）仍可区分，未发生合并失败
被覆盖旧值: 共 2 条入 history，活跃库查不到，仅审计留档                  ← [f]
```

数字稳定性：操作序列与计数逐轮落盘、可复现。唯一波动在 LLM 的格式路由——三次验证运行中，有一次把全部条目路由成了 simple_note。

## 观察什么

- 看输出 [d]：居住地北京→上海经 UPDATE 覆盖，没有误 ADD 并存或 NOOP 漏提取。写入时冲突判定生效（chapter3.md L233）。
- 看输出 [e]：换主体更正后两人过敏仍可区分。判定只看 person/key 等归属字段，不看 backstory。backstory 会合法复述更正事件，参与判定会误报。若真合并，此处改打警告标记（书 L237 失败模式）。
- 看输出 [c][f]：每条 UPDATE 的旧值整体入 history，活跃库即刻查不到。这是写入时方案的代价——实验 3-2 订阅记录逐轮消失即此机理（chapter3.md L118；main.ts:159 入档、:305 输出）。
- 看输出 [b]：关键人物事实走了 advanced_json_card。但路由规则写进提示词不保证被执行（chapter3.md L108）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 冲突判定时机 | LLM 逐轮输出操作集，写入时解决（L229-237） | 无记忆系统，不做逐条事实操作 | Pi 面向项目规则文档，不提取用户事实 |
| 查询侧负担 | 取到的是整理后的当前状态，无需再仲裁（L233） | AGENTS.md 类文件整篇注入 | 整篇文档本来就在场，无需查询 |
| 旧证据去向 | 覆盖即退出活跃库，仅 history 留档、不参与查询 | 无覆盖无历史，改动靠人编辑文件 | 整文件靠版本控制留档（L544 范式） |
| 读取时对照 | 未实现；v3 只 ADD 并存，LoCoMo 71.4→91.6（L235） | 两条路线都没有 | 写入时干净，代价是旧证据即刻消失 |
| 知识单位 | 逐条原子事实，可字段级 UPDATE | 整篇文档，整篇换或人手改 | 前者适合自动提取，后者适合人审阅可撤回 |

出处：chapter3.md L100-108（四格式与路由）、L229-237（操作集与失败模式）、L116-118（实验 3-2）、L233（写入时流程与 v2 审计）、L235-237（v3 读取时方案与 LoCoMo）、L544（文件系统范式）；`pi/packages/coding-agent/src/core/resource-loader.ts:214-233`（loadContextFileFromDir，按固定文件名候选整读）、`:269-303`（loadProjectContextFiles，逐级收集；冲突处理仅去重与 worktree 遮蔽）。
