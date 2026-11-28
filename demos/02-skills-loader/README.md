# 02-skills-loader —— Skill 三层渐进披露装载器

## 目标是什么

用两个原创 Skill（price-compare / refund-terms）复现**渐进式披露**的三层装载机制：层1 元数据（name+description 组成的目录）常驻上下文供模型路由，层2 核心流程（SKILL.md 正文）只在选中后加载，层3 详细资料（references/ 引用文件）只列清单、执行到对应步骤才按需读取——运行后直接量出三层 token 的量级差。
出处：`ai-agent-book/book/chapter2.md:798`（渐进式披露定义）；`chapter2.md:802`（第一层元数据：`---` 分隔的 YAML frontmatter，name+description 组织成目录）；`chapter2.md:804`（description 要写成路由条件：先何时适用、何时跳过，再概括能做什么，含正反例「help with backend」vs「为已有 HTTP 接口编写集成测试」）；`chapter2.md:806`（第二层：选中后完整指令才送入上下文）；`chapter2.md:810`（第三层：复杂操作分散在专项文档，主文件只提供入口）；`chapter2.md:840`（上下文成本 = 目录 + 正文两部分）；`chapter2.md:848`（按需加载与 KV 缓存增长、新内容追加在调用位置保持前缀稳定）。

## 先做什么

- **Node ≥ 23.6**（类型剥离默认启用，`node main.ts` 可直接运行；本 demo 仅在 Node v26.4.0 实测通过）。v22.6–23.5（22.18+ 除外）需显式加 `node --experimental-strip-types main.ts`，直接运行会报 `Unknown file extension ".ts"`；v22.0–22.5 及更早版本（含 Node 18/20）没有类型剥离支持，需先手工去除类型注解转成 `.mjs`。旧版本行为本机无法实测，版本界线依据 Node 官方文档（nodejs.org/api/typescript.html：「v23.6.0, v22.18.0 — Type stripping is enabled by default」），与仓内其他 demo README 口径一致。
- **需要本地 OpenAI 兼容 LLM 服务**：`http://127.0.0.1:3065/v1`，模型 `sn-deepseek-v4-1-flash-1017`。服务由实验环境预先启动，本 demo 不负责拉起。仅做一次 `/chat/completions` 调用（非流式、无工具）。
- **不需要其他依赖**：frontmatter 解析是 main.ts 内 ≤20 行的自写实现（`---` 之间按行拆 `key: value`），不 import Pi，不装任何包。
- **LLM 不可用时会自动回退**：HTTP 错误、超时（45s）或返回非合法 JSON 时，改用固定关键词规则路由（适用词 `比价|对比|到手价` 须命中描述「何时适用」分句、排除词 `浏览|看看` 命中「何时跳过」分句则一票否决），输出注明 `[fallback]`，照常退出 0——回退路径本身就是对照观察点之一。

## 后做什么

```bash
node main.ts          # 全自动：扫描 → 层1 目录 → 单次 chat 路由 → 层2 正文 → 层3 清单 → 三层对比，秒级
node main.ts --deep   # 额外读取第一个引用文件的前 20 行并估算其 token（默认层3 只列清单不读内容）
```

无环境变量配置；LLM 地址、key、模型名按 agent-lab 约定写在 main.ts 顶部常量。

## 会得到什么结果

自查实测（2026-11-28，exit 0，全程秒级）。编写期间本地 LLM 服务持续处于 `routing_cooldown` 限流冷却期（55 分钟内多次间隔重试均返回 HTTP 429），因此自查全程走 `[fallback]` 确定性回退路径——这正是规格对 API 不可用场景的规定行为，输出已注明；服务恢复后重跑，`[3]` 会改走模型路由（合法 JSON 时无 `[fallback]` 前缀），其余步骤不受影响：

- `[1]` 扫描 `skills/` 发现 2 个技能，逐个打印 frontmatter 校验结果：`price-compare：description 140 字符，校验通过（name 规则 + ≤1024，对齐 pi skills.ts:92-127）`、`refund-terms：description 122 字符，校验通过`。
- `[2]` **【层1 目录】**逐条打印两个技能的 name+description（均按「何时适用→何时跳过→能做什么」写成），并给出目录合计：`526 字符 ≈ 132 token（chars/4）——这是所有任务都要付的固定成本`。
- `[3]` 路由：单次 chat（system=『你是路由器，只输出 JSON {"skill":"<name>|none"}』，user=固定查询「帮我对比这两家店的含运费到手价」+ 目录全文，共 554 字符）。服务返回 HTTP 429 时打印 `[fallback] LLM 路由不可用（HTTP 429）→ 改用固定关键词规则`，随后是逐技能规则明细——`price-compare: 适用词命中[对比/到手价] 排除词命中[无]`、`refund-terms: 适用词命中[无] 排除词命中[无]`（refund-terms 描述中的「跨商家比价」在「何时跳过」分句里，不计入适用词命中）——最终 `路由结果：price-compare [fallback]`；服务恢复后同一步骤会打印模型返回的原文，合法 JSON 时直接路由、不出现 `[fallback]` 前缀。
- `[4]` **【层2 正文】**读取 `price-compare/SKILL.md` 全文：`1257 字符 ≈ 314 token，是目录（132 token）的 2.4 倍`，并给出正文开头预览。
- `[5]` **【层3 引用】**扫描正文得到 2 个引用文件：`references/pricing-rules.md：2862 字符 ≈ 716 token`、`references/fx-rates.md：847 字符 ≈ 212 token`，合计 `927 token（只有执行到对应步骤才读取）`；`--deep` 时追加打印第一个引用文件前 20 行的字符数与估算 token。
- `[6]` **三层对比一行表**：`层1 目录 ≈132 token ｜ 层2 正文 ≈314 token（2.4× 目录） ｜ 层3 全部引用 ≈927 token（7.0× 目录）`，结论行给出「若三层全部常驻 ≈ 1373 token，本方案把常驻量压到 10%」。结尾 `demo 完成`。

## 观察什么

- **三层量级差**（书 L798-810 的机制成立与否就看它）：目录 132 ≪ 正文 314（2.4×）≪ 全部引用 927（7.0×）。改动 skills/ 内容后重跑，看这个比例如何变化——把某条 reference 写得越大，第三层的「按需」价值越高；反之若正文被写得太厚（把规则细节全部塞进 SKILL.md），层2 与层3 的差距会塌掉，那正是「主文件只提供入口」（L810）要防止的写法。
- **目录是全体任务付的固定成本，正文只有选中才付**（L840：成本=目录+正文两部分）：`[2]` 行的「所有任务都要付的固定成本」与 `[6]` 行的「常驻量压到 10%」是一对正反句。增加第 3、4 个 skill 会线性抬高目录成本——这是 Skill 生态扩张的直接代价（推导链分两段标注：L832 原文只说 Skills「逐步形成类似 pip、npm 的软件包生态」，给出积累趋势的背景；「积累 → 目录变大 → 固定成本线性抬高」是从 L840「上下文成本 = 目录 + 正文两部分」推出的推论，非 L832 原文）。
- **description 的路由条件写法是否够用**（L804）：LLM 只拿到 name+description 就选对了 skill。做两个对照：(a) 把 description 改成「help with backend」式的宽泛表述（覆盖面过宽），看路由是否变得摇摆或选错；(b) 把查询换成「随便看看有哪些款式」（命中 price-compare「何时跳过」的浏览场景），看模型是否返回 none——这正是 L804 说的排除条件的作用。
- **LLM 路由 vs 关键词回退的一致性**：回退不是哑掉的功能，而是「路由条件的确定性版本」。回退实测选中 price-compare，且输出保留逐技能命中明细——证据链完整可查；LLM 路由的证据是一句 JSON。服务冷却期结束后重跑 `[3]`，对比两条路径是否选中同一 skill：一致说明 description 的路由条件写法（L804）对模型和规则同样有效，不一致则要看模型是被什么措辞带偏的。
- **--deep 与默认模式的差别**：默认层3 只列清单（打印路径+字符数），`--deep` 才真正读第一个引用文件前 20 行。对照两个输出的 `[6]` 行：读 20 行 ≈ 只增几十 token，而读全文是 +716 token——「列出入口」与「加载内容」的成本差一目了然（对应 L810 主文件提供入口、L848 按需加载）。

## 学习到了什么

- **机制**：渐进披露把「发现能力」与「获得流程」拆成两次上下文事件：目录（name+description）常驻让模型在零正文成本下路由；选中后正文整体进入；正文内的 `references/` 路径与 markdown 链接构成第三层入口，清单可扫描、内容按需读。description 不是简介而是**路由条件**——必须先写何时适用、何时跳过（正例/反例），路由器（无论 LLM 还是关键词规则）才能只凭几十 token 判对。
- **权衡**：目录越细路由越准但固定成本越高；正文越全单次加载越省重复读取但按需价值越低；引用文件越薄层3 就退化成层2 的一部分。三条曲线一起决定「哪些信息值得写成 Skill、写成第几层」（L800 用十件商品的例子划界：明细与收货地进当前上下文，可复用的比价口径才写成 Skill）。
- **边界**：(1) `chars/4` 是粗估，中文约 1 字≈0.6 token，真实 tokenizer 下比例不变、绝对值偏小；(2) LLM 路由可能返回 none 或选错（本 demo 如实打印并继续，不强行纠正），固定查询下两者都实测正确，但换查询词没有保证；(3) 关键词回退依赖描述里「何时适用/何时跳过」的分句结构，描述写法一变规则就失效——它演示的是路由条件的可确定性，不是通用路由器；(4) 层3 扫描用正则匹配 `references/` 前缀与 markdown 链接，覆盖不了脚本、模板等其他捆绑资源形态。
- **Pi 对照**（并入机制与差异说明）：
  - `pi/packages/coding-agent/src/core/skills.ts:358-383`：`formatSkillsForPrompt()` 把每个 skill 渲染成 `<skill><name/><description/><location/></skill>` 并加一句「task matches its description 时用 read 工具加载」，demo 的 `renderCatalog()`（main.ts:70）就是它的最小版；差别是 Pi 把 location（SKILL.md 路径）也放进目录，让模型自己用文件工具去读，正文加载发生在工具轨迹里（对应书 L806「后者把选择与加载留在运行轨迹中」）——本 demo 由 Harness 发起一次独立 chat 做路由、选中后直接读文件，等价于书 L806 的「专用激活工具」路线。
  - `pi/packages/coding-agent/src/core/skills.ts:67-77`：`SkillFrontmatter` 除 name/description 外还有 `disable-model-invocation`（只允许显式命令调用、从目录里剔除，L359 处 `visibleSkills` 过滤）；demo 只解析 name/description，演示最小字段集。
  - `pi/packages/coding-agent/src/core/skills.ts:115-124`：`validateDescription` 要求必填且 ≤ `MAX_DESCRIPTION_LENGTH=1024`（skills.ts:14）；demo 的 `validate()` 复刻同一规则并在 `[1]` 打印结果，校验失败不拦截只报告——Pi 会产出 diagnostics（L83-86 的 `LoadSkillsResult`）交上层处理。
  - `pi/packages/coding-agent/src/core/skills.ts:160-172`：`loadSkillsFromDir` 的发现规则（含 SKILL.md 的目录即技能根、不再向内递归；根下散落的 .md 也算 skill）；demo 简化为「skills/ 下每个子目录一个 SKILL.md」两层固定结构，够演示三层披露但不支持散文件形态。
  - `pi/packages/coding-agent/src/core/system-prompt.ts:178-180`：只有当会话里声明了文件读取工具（read/bash，或经其他工具间接可达）时才把 skills 目录挂进 system prompt——工业实现里「目录常驻」是有条件的：连文件工具都没有的读取器（indirect）拿不到入口，目录挂了也没用；demo 固定有文件系统访问，直接挂载。
  - 差异总结：Pi 把路由决策交给模型 + 文件工具（选择与加载留在轨迹中，正文出现在工具结果里，KV 缓存按 L848 追加在前缀后）；本 demo 用一次独立 chat 显式路由并由脚本读文件，好处是路由结果、是否回退、三层 token 都可直接打印观察，代价是多一次模型调用且没有缓存前缀优化——这两个实现点正好是书 L842-846（Claude Code 在调用位置以 user 消息注入 / Codex 分来源组织目录）之外的最简第三种做法。
