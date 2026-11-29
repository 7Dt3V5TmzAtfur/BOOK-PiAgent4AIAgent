# 09-skill-evolution —— 失败轨迹→SKILL.md→注入前后成功率对比（指令类更新）

## 30 秒版本

**一句话定理**：失败提炼成 SKILL.md，只有三行元数据常驻，正文按需加载。

```mermaid
flowchart TB
    A["跑加法任务：基线 3+3 题"] --> B["基线全对：改用预置失败轨迹"]
    B --> C["LLM 提炼 SKILL.md"]
    C --> D["程序校验 name/description"]
    D --> E["注入三行元数据到 system prompt"]
    E --> F["3 个新种子复跑 10~12 位"]
    F --> G["按表 9-3 对比激活率与遵循率"]
```

**开始前你需要知道的 3 件事**

- 改动放什么位置决定影响哪些任务；指令更新要带来源的最小 diff（chapter9.md L122、L126）。
- 输入材料决定规则内容；归纳需要政策与结果校验（chapter9.md L138、L140）。
- 表 9-3 把评估拆成产物激活率与遵循成功率两层（chapter9.md L329-338）。

## 先做什么

- Node ≥ 23.6：`node main.ts` 直接运行（v26.4.0 实测）。v22.6–v22.17 需加 `--experimental-strip-types`，更早版本不支持。
- 本地 LLM 服务（需要，无回退）：OpenAI 兼容 `http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（常量在 `main.ts` 顶部，非流式）。启动方式按实验环境为准，demo 不负责拉起；可用 curl POST `/chat/completions` 探活。
- 服务不可达时非 0 退出，保留已写盘的 Phase1 基线产物 `out/baseline.jsonl`。

## 后做什么

```bash
node main.ts
```

无参数。种子固定（mulberry32：基线 9091-9093、加宽 9094-9096、注入 3101-3103）。产物写 demo 目录内 `out/`：`baseline.jsonl`、`SKILL.md`、`phase3.jsonl`。

## 会得到什么结果

```text
# 一次真实运行（约 60 秒）输出要点；「← [x]」为本 README 标注，非 demo 输出
[1] Phase1 基线（无 skills 块）：7~9 位 3/3 对（seed=9091 输出 "512,435,531"）
    加宽 10~12 位 3/3 对（seed=9094 输出 "1,255,831,121,321"）      ← [a]
    两轮无失败 → 打印「使用预置失败轨迹」                           ← [b]
[2] Phase2 提炼：SKILL.md name=thousand-separator-output
    description 为触发条件式；正文 4 条编号规则、各标来源轨迹        ← [c]
    校验通过：name 字符集/长度、description ≤1024（同 skills.ts:92-127 口径）
[3] Phase3 注入：system prompt 追加 <available_skills> 三行元数据   ← [d]
    3 个新种子第 1 轮即精准 read_file SKILL.md（激活 3/3）          ← [e]
    第 2 轮给出正确格式化答案（判定 3/3）
[4] 对比表（表 9-3）：端到端 3/3→3/3｜激活率 3/3｜遵循率 3/3｜有效率 1/1 ← [f]
demo 完成
```

数字稳定性：成功率类数字依赖模型表现，看趋势。本轮基线过强、无真实失败，故 [1] 改走预置轨迹，[4] 端到端原样报告 3/3→3/3。

## 观察什么

- 看输出 [b]：基线两轮 6 次全对，失败样本为空，改走预置格式类轨迹——输入材料决定规则内容，本次规则落在格式层而非数值层（chapter9.md L138）。
- 看输出 [c]：description 写成触发条件式，每条规则标注来源轨迹——"带来源的最小 diff"落在产物上的形状（chapter9.md L126）。
- 看输出 [d]：常驻上下文只有三行元数据（约 200 字符级），正文靠 read_file 按需加载——渐进披露复用在经验更新场景。
- 看输出 [e]：注入后 3 次全部一步命中 SKILL.md；基线无 skills 块时模型会试探 `read_file path="."`——description 写法直接决定路由精度。
- 看输出 [f]：端到端两栏相同不代表无差异。评估价值在激活/遵循两层拆分：哪层失败修哪层，别只看总分就重写 Skill（chapter9.md L329）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 元数据注入 | skillsBlock()：三行常驻、正文按需读 | formatSkillsForPrompt 同构：三行+按可用工具选提示语（skills.ts:358-388） | 教学单技能，无 XML 转义测试面 |
| 产物校验 | validateSkill()：同款规则+触发条件式+步骤数加码 | validateName/validateDescription（skills.ts:67-127、:92-127） | demo 加门槛保证提炼产物合格 |
| 注入位置 | system prompt 追加一个 section | 先探测 read/bash 工具存在再注入（system-prompt.ts:173-180） | demo 固定 read_file，无探测 |
| 生效方式 | 每次运行重新构建，无会话态 | /reload 显式刷新后立即装载（slash-commands.ts:42） | Pi 有会话态，需显式刷新 |
| 资源治理 | 单技能，无去重 | realpath 去重符号链接、name 冲突诊断（skills.ts:426-455） | 治理随规模而来，教学不需要 |

边界：本 demo 与 Pi 都是"写完即用"，无发布门槛。书 L309-356 的灰度/回归发布闭环与 L375-384 的三道安全边界，两边都没有——提炼方与消费方同模型，无独立验证者。Pi 的进化机制只覆盖两类更新：指令（skills/prompts）与程序（extensions/packages）。

出处：书 `chapter9.md` L120-128（L122、L126、L138、L140）、L132-142、L309-356、L329-338、L375-384；Pi `pi/packages/coding-agent/src/core/skills.ts:67-127、:92-127、:358-388、:426-455`、`pi/packages/coding-agent/src/core/system-prompt.ts:173-180`、`pi/packages/coding-agent/src/core/slash-commands.ts:42`。
