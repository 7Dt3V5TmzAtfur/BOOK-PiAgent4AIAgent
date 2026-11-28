# 09-skill-evolution —— 失败轨迹→SKILL.md→注入前后成功率对比（指令类更新）

## 目标是什么

验证书第 9 章"将经验写成指令"的机制：把 Agent 的失败轨迹交给 LLM 提炼成一份 SKILL.md（指令类更新），再只把它的 `name/description/location` 三行元数据常驻注入 system prompt，观察"基线 → 提炼 → 注入"前后端到端成功率的变化，并按表 9-3 拆分**产物激活率**与**遵循成功率**两层指标。
出处：`ai-agent-book/book/chapter9.md` L120-128（将经验写成指令：改动放什么位置决定影响哪些任务、带来源的最小 diff）、L132-142（例子一：失败轨迹提炼规则，其中 L138"输入材料决定规则内容"、L140"归纳需要政策与结果校验"）、L329-338（表 9-3 分层评估指标）；注入机制对照 `pi/packages/coding-agent/src/core/skills.ts:358-388`。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过）。类型剥离默认开启始于 v23.6.0（Node 官方文档，LTS 线自 v22.18.0 起同样默认开启）；v22.6.0 仅随 `--experimental-strip-types` 标志引入，故 v22.6–v22.17 直接 `node main.ts` 会报 Unknown file extension，需加该标志运行；更早版本不支持。
- 本地 LLM 服务：OpenAI 兼容的 `http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`（demo 顶部常量，支持 tool_calls；流式增量可能先出 reasoning_content 再出 content，本 demo 用非流式调用）。启动方式按实验环境提供的 LLM 服务为准，demo 不负责拉起；可用下面命令确认可达：

  ```bash
  curl -s -m 10 -X POST http://127.0.0.1:3065/v1/chat/completions \
    -H "Content-Type: application/json" -H "Authorization: Bearer 123456789" \
    -d '{"model":"sn-deepseek-v4-1-flash-1017","messages":[{"role":"user","content":"ok?"}],"max_tokens":16}'
  ```

- 服务不可达时本 demo **无回退**：直接以非 0 退出并保留已写盘的 Phase1 基线产物（`out/baseline.jsonl`）。

## 后做什么

```bash
node main.ts
```

无可选参数。随机种子固定在代码顶部（基线 9091-9093、加宽 9094-9096、注入 3101-3103，mulberry32），保证可复现；产物写入 demo 目录内 `out/`（`baseline.jsonl`、`SKILL.md`、`phase3.jsonl`）。

## 会得到什么结果

一次真实运行（约 60 秒）的输出要点，按步骤：

- **[1] Phase1 基线**：system prompt 不含 skills 块，3 个种子跑"计算 a+b 并以千位分隔符输出"。7~9 位 3 次全对（如 seed=9091 期望 512435531，输出 `"512,435,531"` 通过）→ 自动加宽到 10~12 位再跑 3 次（如 seed=9094 期望 1255831121321，输出 `"1,255,831,121,321"` 通过）→ 仍全对，打印"**使用预置失败轨迹**（基线两轮均无失败样本，改用仓库内预置的格式类失败轨迹提炼）"，并把预置轨迹作为来源记录落盘 `baseline.jsonl`。
- **[2] Phase2 提炼**：失败轨迹交给 LLM，产出合格的 SKILL.md（name=`thousand-separator-output`，description 为触发条件式"当任务要求计算整数加法并以带千位分隔符的整数字符串输出结果时使用。"，正文 4 条带编号步骤规则、每条标注"来源：轨迹#1 的<环节>"），按 `pi skills.ts:92-127` 同款校验通过（name 字符集/长度、description ≤1024、触发条件式、步骤数 3~5），全文打印。
- **[3] Phase3 注入**：system prompt 追加 `<available_skills>` 块（仅 name/description/location 三行元数据 + "匹配 description 时用 read_file 读正文"），3 个新种子（10~12 位）。3 次均在第 1 轮即精准 `read_file` 了 SKILL.md（激活 3/3），第 2 轮给出正确格式化答案（判定通过 3/3），记录落盘 `phase3.jsonl`（含完整消息轨迹）。
- **[4] 前后对比表**（对应表 9-3）：端到端成功率 基线 3/3 → 注入后 3/3（本轮基线无真实失败，原样报告）；产物激活率 3/3；遵循成功率 3/3；更新建议有效率（代理：提炼产物通过校验）1/1。结尾打印"demo 完成"。

## 观察什么

- **基线失败类型的构成**：数值错（大数进位）还是格式错（裸数字/分组错位）？SKILL.md 的规则内容应随之变化——对应 L138"输入材料决定规则内容"：只给格式失败就提炼出分组/自检规则；若失败是算错，提炼出的将是数值计算规则。本次基线模型过强（两轮 6 次全对），走了预置格式类失败轨迹，所以规则落在格式层。
- **激活→遵循的传导链**（表 9-3 L329 的分步追问：改得对吗→需要时能加载吗→加载后能照着做吗）：若激活率=1 但仍有答错，输出会明确指向"**遵循层失败**（读了 SKILL.md 未照做）"而非"规则错误"——此时不该重写 Skill，先修执行层（L329 的警告：只看端到端分数就重写 Skill，可能丢掉本来正确的规则）。
- **工具调用噪声**：基线没有 skills 块时，模型也会试探性调 `read_file path="."`（EISDIR 报错）；注入后 3 次全部一步精准命中 SKILL.md 路径——description 的"触发条件式"写法直接决定了路由的精准度。
- **规则的副作用校验**（L140"归纳需要政策与结果校验"）：若提炼出的规则过宽（如"见到加法就转格式流程"），需观察它是否改变了本不该变的行为；本 demo 只有端到端判定，没有书中"再用其他任务检验原边界"的回归环节。
- **常驻上下文成本**：注入的 `<available_skills>` 块每次运行都占 system prompt（本次约 200 字符/token 级开销），对照书中"元数据常驻、正文按需"的权衡。

## 学习到了什么

- **机制**：指令类更新的最小闭环 = 失败轨迹（证据）→ LLM 提炼带来源的规则（L126"带来源的最小 diff"）→ 程序化校验（name/description 合规，L140"归纳需要政策与结果校验"的对应物）→ 元数据注入路由 → 确定性判定重测。SKILL.md 本身不常驻，常驻的只有三行元数据，正文靠工具按需加载——这是"渐进披露"在经验更新场景的复用。
- **权衡**：改动放哪一层（L122）——本任务若把"千位分隔"写进 system prompt 是全局污染，写成程序化后处理最稳，但作为教学场景故意留在 Skill 层，以暴露"激活/遵循"两层可能各自失败；提炼材料的质量决定规则质量（L138），失败轨迹里若混入偶然故障，会提炼出错误归因的规则。
- **边界（必读差距）**：本 demo 与 Pi 都是"写完即用"（无发布门槛）——demo 校验通过即注入即生效，Pi 侧新写的 SKILL.md 经 `/reload`（见下方对照）显式刷新后即装载生效。**没有** chapter9.md L309-356 的持续进化发布闭环（测试环境隔离、发布门槛、灰度接入、回滚），**没有** L375-384 的三道安全边界（证据与指令隔离、测试/生产分离、更新权限与批准权限分离）：本 demo 的提炼方与消费方是同一个模型，没有独立验证者，也没有任何人审环节。
- **Pi 对照**（工业实现与 demo 的差异）：
  - `pi/packages/coding-agent/src/core/skills.ts:358-388` `formatSkillsForPrompt`：元数据块常驻、`<name>/<description>/<location>` 三行、按可用工具选 read/bash/indirect 提示语——demo 的 `skillsBlock()` 与其同构，但只有 1 个技能、无 XML 转义差异测试面。
  - `pi/packages/coding-agent/src/core/skills.ts:67-127`：frontmatter 接口与 `validateName/validateDescription`（≤64 字符、`^[a-z0-9-]+$`、无连续/首尾连字符、description ≤1024）——demo `validateSkill()` 逐条同款校验，并额外加了触发条件式与步骤数两道 demo 门槛。
  - `pi/packages/coding-agent/src/core/skills.ts:426-455`：按 realpath 去重符号链接、name 冲突诊断——demo 单技能，没有这层资源治理。
  - `pi/packages/coding-agent/src/core/system-prompt.ts:173-180`：skills 块作为 system prompt 的一个 section 注入，且先探测 read/bash 工具是否存在——demo 固定用 read_file。
  - `pi/packages/coding-agent/src/core/slash-commands.ts:42`：`/reload` 可在会话内重载技能——Pi 的"写完即用"仍有一个显式刷新动作，demo 每次运行重新构建，无会话态。
