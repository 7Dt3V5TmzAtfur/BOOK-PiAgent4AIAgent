# 02-skills-loader —— Skill 三层渐进披露装载器

## 30 秒版本

**一句话定理：目录常驻路由，正文选中才载，引用执行到才读，token 只付用到的层。**

```mermaid
flowchart TB
    A["扫描 skills/：frontmatter 校验"] --> B["层1 目录常驻：name+description"]
    B --> C["路由：单次 chat，失败走关键词回退"]
    C --> D["层2 选中后读 SKILL.md 正文"]
    D --> E["层3 扫出 references/ 清单"]
    E --> F["执行到对应步骤才读引用"]
```

开始前你需要知道的 3 件事：

- 渐进式披露：Skill 把方法与资料打包复用，办事时才细读相应章节（chapter2.md L798）。
- 三层各管一段：元数据目录、核心流程正文、专项详细资料（chapter2.md L802、L806、L810）。
- description 是路由条件：先写何时适用与何时跳过，再概括能做什么（chapter2.md L804）。

## 先做什么

- Node ≥ 23.6（类型剥离默认启用；本 demo 在 Node v26.4.0 实测通过）。v22.6-23.5 需 `--experimental-strip-types`（22.18+ 除外），更早版本需手工转 `.mjs`。版本界线依据 Node 官方文档。
- 需要本地 OpenAI 兼容服务：`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`，由实验环境预先启动。仅一次非流式 `/chat/completions`（无工具）。
- 无其他依赖：frontmatter 解析是 main.ts 内 ≤20 行自写实现，不 import Pi、不装任何包。
- LLM 不可用自动回退：HTTP 错误、超时（45s）或非法 JSON 时改用关键词规则。适用词 `比价|对比|到手价` 须命中「何时适用」分句，排除词 `浏览|看看` 命中即一票否决。输出注明 `[fallback]`，照常退出 0。

## 后做什么

```bash
node main.ts          # 全自动：扫描 → 目录 → 路由 → 正文 → 引用清单 → 三层对比，秒级
node main.ts --deep   # 额外读第一个引用文件前 20 行并估算 token
```

无环境变量配置；LLM 地址、key、模型名按 agent-lab 约定写在 main.ts 顶部常量。

## 会得到什么结果

2026-11-28 自查实测（exit 0，秒级）。当时服务处于 429 冷却期，`[3]` 走关键词回退；服务恢复后该步改走模型路由，其余不变。

```text
[1] 发现 2 个技能
    price-compare：description 140 字符，校验通过（name 规则 + ≤1024）    ← [a]
    refund-terms：description 122 字符，校验通过
[2] 【层1 目录】两个技能的 name+description，按「何时适用→何时跳过→能做什么」写成
    目录合计 526 字符 ≈ 132 token——所有任务都要付的固定成本              ← [b]
[3] 路由查询 554 字符（含目录全文）
    [fallback] LLM 路由不可用（HTTP 429）→ 改用固定关键词规则
    price-compare: 适用词命中[对比/到手价] 排除词命中[无]
    refund-terms: 适用词命中[无] 排除词命中[无]
    路由结果：price-compare [fallback]                                   ← [c]
[4] 【层2 正文】price-compare/SKILL.md 全文
    1257 字符 ≈ 314 token，是目录（132 token）的 2.4 倍                   ← [d]
[5] 【层3 引用】扫出 2 个引用文件
    references/pricing-rules.md：2862 字符 ≈ 716 token
    references/fx-rates.md：847 字符 ≈ 212 token，合计 927 token          ← [e]
[6] 层1 ≈132 ｜ 层2 ≈314（2.4× 目录） ｜ 层3 全部 ≈927（7.0× 目录）
    若三层全部常驻 ≈1373 token，本方案把常驻量压到 10%                    ← [f]
demo 完成
```

数字稳定性：token 为 chars/4 粗估，中文约 1 字 ≈ 0.6 token，比例不变、绝对值偏小。回退路由结果对固定查询实测正确，换查询词没有保证。

## 观察什么

- 看输出 [a]：描述 140/122 字符均过校验（name 规则 + ≤1024）。校验只报告不拦截，失败也能继续跑。
- 看输出 [b]：目录是全体任务的固定成本，随 skill 数线性抬高。这是从成本模型推出的推论，书原文只说生态积累趋势（L840、L832）。
- 看输出 [c]：回退选中 price-compare 且保留逐技能命中明细。回退是路由条件的确定性版本；服务恢复后对比两条路径是否同选。对照：改宽泛描述看摇摆、换「随便看看」查询看 none（L804）。
- 看输出 [d]：正文 314 token 只有选中才付。2.4× 目录的差值就是按需加载省下的常驻量（L840）。
- 看输出 [e]：引用 927 token（7.0× 目录），执行到才读。对照 `--deep`：读前 20 行只增几十 token，「列入口」与「装内容」成本差一目了然。层3 扫描是正则，覆盖不了脚本、模板等捆绑形态。
- 看输出 [f]：常驻量压到 10%。若把规则细节全塞进 SKILL.md，层2 与层3 的差距会塌掉（L810）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 目录渲染 | renderCatalog() 最小版目录 | formatSkillsForPrompt 渲染 `<skill>` 标签且含 location | Pi 把正文加载留在工具轨迹里（L806） |
| frontmatter 字段 | 只解析 name+description | 另有 disable-model-invocation，命中即剔除出目录 | demo 演示最小字段集 |
| 校验 | validate() 复刻同一规则，只报告 | validateDescription 必填且 ≤1024，产出 diagnostics | Pi 把失败交上层处理 |
| 发现规则 | skills/ 每个子目录一个 SKILL.md | 目录即技能根、根下散落 .md 也算、不再内递归 | 固定两层结构够演示但不通用 |
| 目录挂载 | 固定有文件系统访问，直接挂 | 声明文件读取工具后才挂进 system prompt | 目录常驻在工业实现里是有条件的 |
| 路由方式 | 一次独立 chat 显式路由 | 模型 + 文件工具，选择与加载留在轨迹中 | demo 可打印观察，代价是多一次调用 |

出处：书 chapter2.md L798、L800、L802、L804、L806、L810、L832、L840、L842-846、L848；Pi skills.ts:14、:67-77、:83-86、:92-127、:115-124、:160-172、:358-383（visibleSkills 在 :359）、system-prompt.ts:178-180。
