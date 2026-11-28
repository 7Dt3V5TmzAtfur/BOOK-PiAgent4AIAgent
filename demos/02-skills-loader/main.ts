// agent-lab demo 02-skills-loader —— Skill 三层渐进披露装载器
// 对齐 ai-agent-book/book/chapter2.md L796-813（三层：元数据→核心流程→详细资料）
// 与 L840-848（目录常驻、正文选中后加载、引用文件按需读取的上下文位置）。
// 零依赖单文件 ESM；Node >= 22.6 直接 node main.ts 运行；禁止 npm install。
//
// 机制地图（按输出阶段 [1]-[6]）：
// [1] 扫描 skills/，解析并校验 frontmatter（name+description，书 L802）；
// [2] 层1 目录：只有 name+description 常驻上下文，供模型路由（书 L802；成本 = 所有任务都要付的固定成本，L840）；
// [3] 路由：单次 chat 凭目录选技能；LLM 不可用/不合法 JSON 时回退到"关键词规则"——路由条件的确定性版本（书 L804）；
// [4] 层2 正文：选中后才把 SKILL.md 全文送入上下文（书 L806）；
// [5] 层3 引用：扫描正文里的 references/ 与链接，只列清单不加载（书 L810"主文件只提供入口"）；
// [6] 三层 token 对比：目录 ≪ 正文 ≪ 全部引用，量化渐进披露省下的常驻量。
// 关键教学点：description 不是简介而是路由条件——先写何时适用/何时跳过，路由器才能只凭几十 token 判对（书 L804）。

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const SKILLS_DIR = join(import.meta.dirname, "skills");
// 固定查询来自书 L800 的划界例子：跨商家比价的"口径"是可复用知识（值得写成 Skill），
// 而单次查询的商品明细应留在当前上下文 —— 查询词恰好命中 price-compare 描述的"何时适用"分句。
const QUERY = "帮我对比这两家店的含运费到手价"; // 书 L800：跨商家比价场景
// --deep：额外真读第一个引用文件的前 20 行（默认层3 只列清单）
const DEEP = process.argv.includes("--deep");
// est 用 chars/4 粗估：中文约 1 字≈0.6 token，绝对值偏小但三层之间的比例不变 —— 比例才是本 demo 的结论。
const est = (chars: number) => Math.round(chars / 4); // 估算 token ≈ chars/4

// raw 与 body 的分工就是层2/层3 的分工：raw（frontmatter+正文）是选中后整体加载的量（层2 计量），
// body 是层3 引用扫描的来源 —— frontmatter 之外的一切都属于"正文"。
interface Skill {
  name: string;
  description: string;
  dir: string;
  raw: string; // SKILL.md 全文（frontmatter + 正文），层2 加载量
  body: string; // frontmatter 之后的正文，层3 引用在此扫描
}

// ---------- 步骤 1：扫描 skills/，自写 frontmatter 解析（对齐书 L802：--- 分隔的 name+description） ----------
// 解析器刻意 ≤20 行且不引依赖：演示"元数据层"的本质只是两条键值对，不值得为它拉一个 YAML 库；
// 副作用是只支持扁平 key: value（嵌套/列表不支持）——教学最小集，够用即可。
// 正则同时容忍 \r\n 与结尾空白；frontmatter 缺失时全文当正文（空 meta），不会让装载崩溃。
function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {};
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta, body: text };
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    if (key) meta[key] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, "");
  }
  return { meta, body: text.slice(m[0].length) };
}

function loadSkills(): Skill[] {
  // 发现规则是 Pi loadSkillsFromDir（skills.ts:160-172）的最小版：目录即技能根、以 SKILL.md 为入口、不再向内递归；
  // Pi 还支持根下散落的 .md 也算 skill，本 demo 固定两层结构，够演示三层披露。
  const out: Skill[] = [];
  for (const ent of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue; // 书 L802/SKILL.md 约定：子目录即技能，只认 SKILL.md
    const p = join(SKILLS_DIR, ent.name, "SKILL.md");
    if (!existsSync(p)) continue;
    const raw = readFileSync(p, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    out.push({
      name: String(meta.name ?? ent.name),
      description: String(meta.description ?? ""),
      dir: join(SKILLS_DIR, ent.name),
      raw,
      body,
    });
  }
  return out;
}

// 校验规则对齐 pi/packages/coding-agent/src/core/skills.ts:92-127（name 正则、description 必填且 ≤1024）
// 为什么 description 要限制长度：它是常驻目录的一部分（所有任务都要付的固定成本，书 L840），
// 写得再长也只是路由条件 —— 详细内容应该下沉到层2/层3，而不是塞进元数据。
// 校验失败不拦截、只报告（Pi 产出 diagnostics 交上层处理，skills.ts:83-86）——装载器不做裁判。
function validate(s: Skill): string[] {
  const errs: string[] = [];
  if (!/^[a-z0-9]+$/.test(s.name.replace(/-/g, "")) || s.name.startsWith("-") || s.name.endsWith("-"))
    errs.push("name 不符合小写字母数字连字符规范");
  if (!s.description.trim()) errs.push("description 为空");
  else if (s.description.length > 1024) errs.push(`description 超过 1024 字符（${s.description.length}）`);
  return errs;
}

// ---------- 层1 目录：只装 name+description（对齐 pi skills.ts:358-383 的 <available_skills> 形态） ----------
// 目录是渐进披露的第一层，也是唯一常驻层：每个 skill 只占几十 token，但生态每加一个 skill 它就线性变大
// ——「目录是全体任务的固定成本，正文只有选中才付」（书 L840）。渲染成结构化标签而非自由文本，
// 是为了让模型把"候选清单"与"用户请求"分开读；Pi 版还把 location（SKILL.md 路径）放进目录，
// 让模型自己用文件工具去读（选择与加载留在轨迹中，书 L806），本 demo 由 Harness 代读。
function renderCatalog(skills: Skill[]): string {
  const lines = [
    "以下技能提供特定任务的专业流程。任务匹配某技能的描述时，先读取该技能的 SKILL.md 再执行；都不匹配则不加载。",
    "<available_skills>",
  ];
  for (const s of skills) {
    lines.push("  <skill>", `    <name>${s.name}</name>`, `    <description>${s.description}</description>`, "  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

// ---------- 路由：单次 chat；LLM 失败或非合法 JSON → 固定关键词规则回退 ----------
// 路由器只拿到 name+description 就要选对 skill —— 这正是书 L804"description 要写成路由条件"的验证场：
// 何时适用/何时跳过写在描述里，模型凭几十 token 就能判对；system 提示强制只输出 JSON，
// 是为了让路由结果可机读、失败可判（自由文本的"看起来选对了"无法核查）。
async function chatJSON(system: string, user: string): Promise<{ text: string; reasoning: boolean }> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: any = await res.json();
  const msg = data?.choices?.[0]?.message ?? {};
  return { text: String(msg.content ?? "").trim(), reasoning: Boolean(msg.reasoning_content) };
}

// 提取结果的三态返回是刻意的：null = 模型明确说 none（合法结果，不加载任何正文）；
// undefined = 输出不可判读（JSON 坏/技能名不在目录）→ 上层走回退。两种"没选中"语义完全不同，
// 混为一谈会把"模型拒绝"误报成"路由故障"。容忍 ```json 围栏与前后杂文，是兼容推理模型爱加说明的现实。
function extractSkill(text: string, names: string[]): string | null | undefined {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const s = fence ? fence[1] : text;
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return undefined;
  try {
    const skill = JSON.parse(s.slice(a, b + 1))?.skill;
    if (skill === "none") return null;
    if (typeof skill === "string" && names.includes(skill)) return skill;
    return undefined;
  } catch {
    return undefined;
  }
}

// [fallback] 固定关键词规则：适用词/排除词须落在描述的对应分句里（书 L804：何时适用→何时跳过→能做什么）
// 回退不是哑功能，而是"路由条件的确定性版本"：它复用描述里同一套分句结构做匹配，
// 依赖描述按 L804 的固定顺序书写 —— 描述写法一变规则就失效，这本身就是"结构化描述"价值的反面证明。
const APPLY_WORDS = ["比价", "对比", "到手价"];
const SKIP_WORDS = ["浏览", "看看"];

// 按"何时适用→何时跳过→能做什么"分句切描述：关键词必须命中对应分句才算数 ——
// 这一条是关键词路由可信的关键（否则 refund-terms 描述里"跨商家比价"出现在跳过分句，会被误判为适用）。
function clauseOf(desc: string, from: string, to: string): string {
  const a = desc.indexOf(from);
  if (a < 0) return "";
  const b = to ? desc.indexOf(to, a + from.length) : -1;
  return b < 0 ? desc.slice(a) : desc.slice(a, b);
}

function routeByRule(query: string, skills: Skill[]): { name: string | null; trace: string[] } {
  // 计分式选择：排除词一票否决（veto），适用词多者优先 —— 与 L804"正例/反例"的路由条件一一对应；
  // 逐技能输出命中明细（trace），让回退路径的证据链可查（README 强调：回退证据是逐条明细，LLM 路由只有一句 JSON）。
  let best: { name: string; hits: string[] } | null = null;
  const trace: string[] = [];
  for (const s of skills) {
    const applySeg = clauseOf(s.description, "何时适用", "何时跳过");
    const skipSeg = clauseOf(s.description, "何时跳过", "能做什么");
    const veto = SKIP_WORDS.filter((w) => query.includes(w) && skipSeg.includes(w)); // 查询命中该技能的排除场景
    const hits = APPLY_WORDS.filter((w) => query.includes(w) && applySeg.includes(w));
    trace.push(`${s.name}: 适用词命中[${hits.join("/") || "无"}] 排除词命中[${veto.join("/") || "无"}]`);
    if (veto.length === 0 && hits.length > (best ? best.hits.length : -1)) best = { name: s.name, hits };
  }
  return { name: best ? best.name : null, trace };
}

// ---------- 层3：扫描正文里的 references/ 路径与 markdown 链接 ----------
// 第三层只找"入口"不读"内容"：正则匹配 references/ 前缀与相对链接，覆盖不到脚本/模板等其他捆绑形态（README 边界）。
// 入口清单可扫描，文件本体执行到对应步骤才按需读取 —— 这是书 L810"复杂操作分散在专项文档、主文件只提供入口"。
function findReferences(body: string): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(/references\/[\w.\-/]+/g)) found.add(m[0]);
  for (const m of body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (!/^(https?:|mailto:|#)/.test(m[1])) found.add(m[1].replace(/^\.\//, ""));
  }
  return [...found];
}

async function main() {
  // [1] 扫描与校验：把"目录里有什么"先钉在输出上，后面 [2]-[6] 的量级差才有对照基准。
  console.log("demo 02-skills-loader —— Skill 三层渐进披露：目录常驻、正文按选中加载、引用文件按需读取");
  console.log(`    出处 chapter2.md L796-813 / L840-848；LLM: ${MODEL} @ ${BASE_URL}${DEEP ? "；--deep：额外读第一个引用文件前 20 行" : ""}`);

  const skills = loadSkills();
  console.log(`\n[1] 扫描 ${SKILLS_DIR}：发现 ${skills.length} 个技能；frontmatter 用 ≤20 行自写解析器（--- 之间按行拆 key: value），不 import Pi`);
  for (const s of skills) {
    const errs = validate(s);
    console.log(`    - ${s.name}：description ${s.description.length} 字符，校验${errs.length ? "失败：" + errs.join("；") : "通过（name 规则 + ≤1024，对齐 pi skills.ts:92-127）"}`);
  }
  if (skills.length === 0) {
    console.error("skills/ 下没有任何技能，退出");
    process.exit(1);
  }

  const catalog = renderCatalog(skills);
  // [2] 层1 的关键读数是"目录合计"：这是所有任务都要付的固定成本（书 L840），
  // 与 [6] 的"常驻量压到 X%"互为正反句 —— 增加技能会线性抬高这个数（Skill 生态扩张的直接代价）。
  console.log("\n[2] 【层1 目录】常驻上下文的只有 name+description：");
  for (const s of skills) console.log(`    - ${s.name}：${s.description}`);
  console.log(`    目录合计 ${catalog.length} 字符 ≈ ${est(catalog.length)} token（chars/4）——这是所有任务都要付的固定成本`);

  const sys = '你是路由器，只输出 JSON {"skill":"<name>|none"}，name 必须来自目录，否则输出 none。不要输出任何解释。';
  const user = `用户请求：${QUERY}\n\n技能目录：\n${catalog}`;
  // [3] 路由输入 = 固定查询 + 目录全文，共几百字符：模型只在"目录"这个常驻层上做决策，正文零成本参与。
  // none 是合法结果（渐进披露允许"都不匹配"）；路由到 none 时目录照样常驻，只是省下层2/层3 的加载。
  console.log(`\n[3] 路由（单次 chat）：user = 固定查询「${QUERY}」+ 目录全文，共 ${user.length} 字符 ≈ ${est(user.length)} token`);
  let picked: string | null | undefined;
  let viaFallback = false;
  // 回退触发条件 = "路由不可判读"：HTTP 错误、超时（45s）、content 不是合法 JSON 或技能名不在目录。
  // 模型明确返回 none 不算故障（extractSkill 返回 null），照常走"不加载正文"分支。
  try {
    const { text, reasoning } = await chatJSON(sys, user);
    const head = text.length > 140 ? text.slice(0, 140) + "…" : text || "(空 content)";
    console.log(`    模型返回${reasoning ? "（含 reasoning_content，取 content）" : ""}：${head}`);
    picked = extractSkill(text, skills.map((s) => s.name));
    if (picked === undefined) throw new Error("content 不是合法的 {\"skill\":…} JSON，或技能名不在目录中");
  } catch (e: any) {
    console.log(`    [fallback] LLM 路由不可用（${String(e?.message ?? e)}）→ 改用固定关键词规则：适用词[${APPLY_WORDS.join("/")}]、排除词[${SKIP_WORDS.join("/")}]，须命中描述对应分句`);
    const rule = routeByRule(QUERY, skills);
    picked = rule.name;
    viaFallback = true;
    for (const t of rule.trace) console.log(`      规则明细 ${t}`);
  }
  if (picked === null) {
    // none 是路由的合法输出而非失败：目录照样常驻（固定成本已付），正文/引用零加载 ——
    // 渐进披露的收益结构允许"这轮什么都不装"。
    console.log(`    路由结果：none（不加载任何正文）${viaFallback ? " [fallback]" : ""}——目录仍常驻，正文零增量`);
  } else {
    console.log(`    路由结果：${picked}${viaFallback ? " [fallback]" : ""}`);
  }

  // [4] 层2：正文整体进入上下文是"选中之后"才发生的一次性事件（书 L806）——
  // 对齐书 L848：新内容追加在调用位置，既有前缀（目录+历史）不变，KV 缓存仍可复用。
  const sel = skills.find((s) => s.name === picked);
  let layer2Chars = 0;
  console.log("\n[4] 【层2 正文】选中后才把 SKILL.md 全文送入上下文：");
  if (!sel) {
    console.log("    （路由为 none，跳过层2/层3——渐进披露允许「不加载任何正文」这一结果）");
  } else {
    layer2Chars = sel.raw.length;
    const firstLine = sel.body.split(/\r?\n/).find((l) => l.trim()) ?? "";
    console.log(`    ${sel.name}/SKILL.md 全文 ${sel.raw.length} 字符 ≈ ${est(sel.raw.length)} token，是目录（${est(catalog.length)} token）的 ${(sel.raw.length / catalog.length).toFixed(1)} 倍`);
    console.log(`    正文开头：${firstLine}`);
  }

  // [5] 层3：只列清单（路径+字符数），默认连内容都不读 —— "[5] 列入口"与"读全文"的成本差用 --deep 对比；
  // 缺失的引用文件如实标注（技能包完整性是三层机制能工作的前提）。
  let layer3Chars = 0;
  let refCount = 0;
  console.log("\n[5] 【层3 引用】扫描正文中出现的 references/ 路径与 markdown 链接，仅列清单不自动加载：");
  if (!sel) {
    console.log("    （无选中技能，跳过）");
  } else {
    // 清单阶段就统计字符/token（要读文件，但内容只用于计量展示，不进入"上下文"）——
    // 对比 --deep 的"真读前 20 行"：两档成本差就是"列入口"与"加载内容"的差别（书 L810/L848）。
    const refs = findReferences(sel.body);
    const rows = refs.map((rel) => {
      const abs = resolve(sel.dir, rel);
      let chars = 0;
      let exists = existsSync(abs);
      if (exists) chars = readFileSync(abs, "utf8").length;
      return { rel, chars, exists };
    });
    for (const r of rows) {
      console.log(`    - ${r.rel}：${r.exists ? `${r.chars} 字符 ≈ ${est(r.chars)} token` : "文件缺失!"}`);
      if (r.exists) {
        layer3Chars += r.chars;
        refCount += 1;
      }
    }
    console.log(`    引用合计 ${refCount} 个文件 ${layer3Chars} 字符 ≈ ${est(layer3Chars)} token（只有执行到对应步骤才读取）`);
    if (DEEP) {
      const first = rows.find((r) => r.exists);
      if (first) {
        const head20 = readFileSync(resolve(sel.dir, first.rel), "utf8").split(/\r?\n/).slice(0, 20).join("\n");
        console.log(`    [--deep] ${first.rel} 前 20 行：${head20.length} 字符 ≈ ${est(head20.length)} token（全文 ${first.chars} 字符）`);
      }
    }
  }

  // [6] 收束到三层比例：目录 ≪ 正文 ≪ 全部引用（书 L798-810 的机制成立与否就看这个量级差）；
  // 若把规则细节全塞进 SKILL.md，层2/层3 差距会塌掉 —— 那正是 L810"主文件只提供入口"要防止的写法。
  console.log("\n[6] 三层加载量对比（估算 token = 字符/4）：");
  const t1 = est(catalog.length);
  const t2 = est(layer2Chars);
  const t3 = est(layer3Chars);
  const parts = [`层1 目录 ≈${t1} token`, sel ? `层2 正文 ≈${t2} token（${(t2 / t1).toFixed(1)}× 目录）` : "层2 正文 未加载", sel ? `层3 全部引用 ≈${t3} token（${(t3 / t1).toFixed(1)}× 目录）` : "层3 引用 未加载"];
  console.log(`    ${parts.join(" ｜ ")}`);
  if (sel) {
    const all = catalog.length + layer2Chars + layer3Chars;
    console.log(`    结论：目录 ≪ 正文 ≪ 全部引用；若三层全部常驻 ≈ ${est(all)} token，本方案把常驻量压到 ${((catalog.length / all) * 100).toFixed(0)}%（书 L840：成本 = 目录 + 选中正文两部分）`);
  }
  console.log("\ndemo 完成");
}

main().catch((e) => {
  console.error(`demo 异常退出：${e?.stack ?? e}`);
  process.exit(1);
});
