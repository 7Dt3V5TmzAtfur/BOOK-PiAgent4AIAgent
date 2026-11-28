// agent-lab demo 09-skill-evolution —— 失败轨迹 → SKILL.md → 注入前后成功率对比（指令类更新）
// 对齐 ai-agent-book/book/chapter9.md L120-128（将经验写成指令：位置决策、带来源最小 diff）
// 与 L132-142（例子一：失败轨迹提炼规则；L138"输入材料决定规则内容"、L140"归纳需要政策与结果校验"）。
// 注入机制对照 pi/packages/coding-agent/src/core/skills.ts:358-388（<available_skills> 元数据常驻 + 按需 read_file 正文）。
// 零依赖单文件 ESM；Node >= 23.6 直接 node main.ts 运行；禁止 npm install。
//
// 机制地图（四个阶段，与输出 [1]-[4] 一一对应）：
//   [1] Phase1 基线——system prompt 不含 skills 块，固定种子跑"计算 a+b 并按千位分隔符输出"，收集失败轨迹；
//   [2] Phase2 提炼——失败轨迹交 LLM 写 SKILL.md，程序化校验（name/description/触发条件式/步骤数）合格才算有效更新；
//   [3] Phase3 注入——只把 name/description/location 三行元数据常驻进 system prompt，新种子重测，区分"激活/遵循"两层；
//   [4] Phase4 对比——按表 9-3（chapter9.md L329-338）输出分层指标，而不是只报一个端到端分数。
// 全程确定性判定（judge）：前后对比的差异只能来自 skills 块这一处提示词变化，不会混入判定噪声。

import { mkdirSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

// 本地 OpenAI 兼容端点与模型（README"先做什么"）：非流式调用；服务不可达时本 demo 无回退、非 0 退出——
// 这是有意不降级：半途换通路会让前后对比混入不同来源的数字，教学结论失去单变量性。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const DEMO = import.meta.dirname; // 所有运行时产物都落在 demo 目录内
// 产物路径全部收敛在 demo 目录 out/ 内：baseline.jsonl=基线证据、SKILL.md=提炼产物、phase3.jsonl=注入组完整轨迹。
const OUT = join(DEMO, "out");
const SKILL_PATH = join(OUT, "SKILL.md"); // Phase3 <location> 指向的技能正文
const BASELINE_JSONL = join(OUT, "baseline.jsonl");
const PHASE3_JSONL = join(OUT, "phase3.jsonl");
const FMT = /^-?[0-9]{1,3}(,[0-9]{3})*$/; // 规格指定的千位分隔符判定正则

// 固定种子（规格："失败时无回退（种子指定）"）：基线 9091-9093，加宽 9094-9096，注入 3101-3103
const SEEDS = { base: [9091, 9092, 9093], wide: [9094, 9095, 9096], inject: [3101, 3102, 3103] };
// 种子决定题目（a、b 由它派生），也决定实验的可复现性；注入组刻意换 3 个新种子——测的是"没参与过提炼的
// 新实例能否用上经验"（表 9-3 的"独立任务集收益"），而不是对提炼材料的记忆。
// 两档难度区间：7~9 位通常一次过；10~12 位是大数进位+分组的高发失败区——加宽档用来"逼出"失败轨迹。
const RNG7_9 = { lo: 1_000_000, hi: 1_000_000_000 }; // 7~9 位
const RNG10_12 = { lo: 1_000_000_000, hi: 1_000_000_000_000 }; // 10~12 位

// 预置失败轨迹（仅当基线两轮都无失败样本时启用，输出会注明"使用预置失败轨迹"）
// 形状是"数值对、格式错"（valueOk=true / formatOk=false）的格式类失败：兜底材料也要有明确失败类型，
// 因为失败类型决定提炼出的规则内容（chapter9.md L138"输入材料决定规则内容"）。
const PRESET_FAILURE = {
  seed: 0, a: 73829154, b: 49261730, sum: 123090884, output: "123090884", valueOk: true, formatOk: false,
  toolCalls: [] as any[], detail: ["123090884→123090884"],
  // messages 用占位符复述当时的上下文形态（无 skills 块），作为提炼材料的"轨迹来源"落盘——保留证据而非只留结论。
  messages: [
    { role: "system", content: "(任务说明 system prompt，无 skills 块)" },
    { role: "user", content: "任务A：计算 73829154 + 49261730，并以千位分隔符的整数字符串输出结果。只输出结果字符串本身，不要输出任何解释。" },
    { role: "assistant", content: "123090884" },
  ],
};

// 可播种的伪随机数生成器：难度（a、b 的位数与取值）完全由种子决定——同一种子永远同一道题，
// 失败因此可复现、提炼材料可复查；这是"确定性实验"的地基。
function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
// randInt：[lo, hi) 区间整数采样——题目难度区间的直接实现。
const randInt = (rnd: () => number, lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo));

// 确定性判定（规格）：最终文本中解析出的整数数值等于 a+b，且其书写形式匹配千位分隔符正则
// 判定拆成"数值对/格式对"两个独立维度是本 demo 的关键设计：失败类型（算错 vs 格式错）由此可观测，
// 而失败类型决定 SKILL.md 规则落在哪一层（chapter9.md L138）——判定不分类，经验就只能盲写。
// detail 保留每个数字候选的解析过程：失败样本落盘后仍能看出"模型写了什么、被解析成什么"。
function judge(text: string, sum: number) {
  const cands = [...text.matchAll(/-?[0-9][0-9,，]*/g)].map((m) => m[0]);
  const detail = cands.map((c) => `${c}→${Number(c.replace(/[，,]/g, ""))}`);
  let valueOk = false, formatOk = false, matched = "";
  for (const c of cands) {
    if (Number(c.replace(/[，,]/g, "")) === sum) {
      valueOk = true;
      if (FMT.test(c)) { formatOk = true; matched = c; }
    }
  }
  return { valueOk, formatOk, success: valueOk && formatOk, matched, detail };
}

// 薄 API 封装：用非流式调用（README：流式增量可能先出 reasoning_content 再出 content，非流式规避解析顺序问题）；
// 不做任何重试，HTTP/结构异常直接抛给顶层 catch——失败要显式暴露而不是被静默吞掉。
// max_tokens 按调用目的分开（任务 2000 / 提炼 4000）：提炼要一次容纳整份 SKILL.md。
async function chat(messages: any[], opts: { tools?: any[]; maxTokens: number; temperature?: number }) {
  const body: any = { model: MODEL, messages, max_tokens: opts.maxTokens };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.tools) body.tools = opts.tools;
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`LLM API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error(`LLM API 响应缺少 choices[0].message：${JSON.stringify(data).slice(0, 200)}`);
  return msg as { role: string; content?: string; tool_calls?: any[] };
}

// 工具面只放一个 read_file：注入后"匹配 description → read_file 读正文 → 按正文执行"的渐进披露闭环要靠它完成；
// 工具面越小，"工具调用噪声"越容易被归因（基线时模型会试探 read_file path="."，注入后应一步命中 SKILL.md）。
const TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "读取一个文本文件的完整内容。仅允许读取当前工作目录（demo 目录）内的文件。",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "文件路径，绝对路径或相对于工作目录" } },
      required: ["path"],
    },
  },
}];

// 一切文件操作限制在 demo 目录内；模型生成的工具调用先打印再执行
// 模型生成的路径不可信：先归一化再校验是否落在 demo 目录内，越界时把错误文本当 tool result 回灌（而非抛异常），
// 让 agent 循环有机会自我纠正；读取内容截断 6000 字符，防止 SKILL.md 之外的意外文件撑爆上下文。
function readFileSafe(p: string): { ok: boolean; abs: string; text: string } {
  const abs = isAbsolute(p) ? resolve(p) : resolve(DEMO, p);
  if (abs !== DEMO && !abs.startsWith(DEMO + "/"))
    return { ok: false, abs, text: `错误：路径越界，仅允许读取 demo 目录内的文件（请求：${p}）` };
  try {
    const t = readFileSync(abs, "utf8");
    return { ok: true, abs, text: t.length > 6000 ? t.slice(0, 6000) + "\n…(截断)" : t };
  } catch (e: any) {
    return { ok: false, abs, text: `错误：无法读取文件 ${p}（${e?.code ?? e?.message}）` };
  }
}

// 基线 system prompt：不含任何 skills 信息。Phase3 的唯一实验变量就是往它末尾追加 skillsBlock()——
// "固定任务、只换提示词"使前后成功率差异可以干净地归因到注入这一处（chapter9.md L122：改动放哪一层决定影响哪些任务；
// 这里故意留在 Skill 层而不是写进 system prompt 或程序化后处理，以暴露"激活/遵循"两层各自可能失败）。
const SYS_BASE = "你是一个严谨的算术助手。请完成用户给出的算术任务，并严格按照用户消息中要求的输出格式作答。你可以使用 read_file 工具查看工作目录内的文件。";

// 最小 agent 循环：system prompt（任务说明 + 可选 skills 块）+ user 任务 + read_file 工具，最多 3 轮
// temperature 0.6 保留真实模型的逐次波动（教学上正要看"逐次不一致"），种子固定保证题目不变；
// 3 轮上限防失控循环。activated 只在真实读到 SKILL.md 时置位——"产物激活率"的证据是工具调用记录，不是模型自述。
async function runAgent(seed: number, lo: number, hi: number, skillBlock: string | null) {
  const rnd = mulberry32(seed);
  const a = randInt(rnd, lo, hi), b = randInt(rnd, lo, hi), sum = a + b;
  const messages: any[] = [
    { role: "system", content: SYS_BASE + (skillBlock ?? "") },
    { role: "user", content: `任务A：计算 ${a} + ${b}，并以千位分隔符的整数字符串输出结果。只输出结果字符串本身，不要输出任何解释。` },
  ];
  let activated = false, output = "";
  const toolCalls: { path: string; ok: boolean }[] = [];
  // 每轮：请求模型 → 有 tool_calls 则执行并回灌 → 无 tool_calls 即视为最终答案退出（ReAct 循环的停止条件）。
  for (let turn = 1; turn <= 3; turn++) {
    const msg = await chat(messages, { tools: TOOLS, maxTokens: 2000, temperature: 0.6 });
    const calls = msg.tool_calls ?? [];
    // 回传时不带 reasoning_content（推理模型的思考内容不进入下一轮输入）
    messages.push({ role: "assistant", content: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}) });
    if (calls.length === 0) { output = String(msg.content ?? "").trim(); break; }
    // 执行本轮全部工具调用：每个结果按 tool_call_id 回灌，模型下一轮据此继续；不再有调用即上一行退出。
    for (const c of calls) {
      let args: any = {};
      try { args = JSON.parse(c.function?.arguments ?? "{}"); } catch { /* 参数非法按空处理 */ }
      const p = String(args.path ?? "");
      console.log(`    [tool] 第${turn}轮 read_file path="${p}"`); // 先打印模型生成的调用
      const r = readFileSafe(p);
      console.log(`    [tool] → ${r.ok ? "读取成功" : r.text}`);
      toolCalls.push({ path: p, ok: r.ok });
      if (r.ok && r.abs === resolve(SKILL_PATH)) activated = true; // 激活 = 实际读取了 SKILL.md
      messages.push({ role: "tool", tool_call_id: c.id, content: r.text });
    }
  }
  // 返回值携带完整 messages（含 system）——提炼材料要"带来源"，失败轨迹必须可回放（chapter9.md L126）。
  return { seed, a, b, sum, output, activated, toolCalls, messages, ...judge(output, sum) };
}

// <available_skills> 块：仅 name/description/location 三行元数据常驻（对照 pi skills.ts:365-385）
// description 是唯一的路由键：模型决定"要不要 read_file"全靠读它——所以提炼 prompt 强制写成触发条件式
// "当…时…使用"，路由精准度直接由 description 的写法决定（README 观察点"工具调用噪声"条）。
// 正文不进 system prompt：常驻成本只有三行元数据，正文靠工具按需加载——"渐进披露"在经验更新场景的复用
// （对照 pi/packages/coding-agent/src/core/skills.ts:358-388 与 pi/packages/coding-agent/src/core/system-prompt.ts:173-180）。
// esc() 做 XML 转义：description 来自 LLM 自由生成，写进 XML 结构前必须防结构性破坏。
function skillsBlock(name: string, description: string, loc: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  return [
    "",
    "以下技能为特定任务提供专门的操作说明。当任务与某个技能的 description 匹配时，先用 read_file 读取其 location 指向的文件正文，再按正文执行。",
    "",
    "<available_skills>",
    "  <skill>",
    `    <name>${esc(name)}</name>`,
    `    <description>${esc(description)}</description>`,
    `    <location>${esc(loc)}</location>`,
    "  </skill>",
    "</available_skills>",
  ].join("\n");
}

// frontmatter 解析 + 校验（对齐 pi skills.ts:92-127：name 字符集/长度、description 必填/≤1024）
// 为什么要有这道程序化校验：LLM 提炼的产物不能直接信任着注入——对应 chapter9.md L140"归纳需要政策与结果校验"。
// 校验失败宁可退出也不降级注入，否则"产物不合格"与"注入无效"两种失败混在一起，Phase4 的分层指标失去意义。
// 触发条件式与步骤数两道是 demo 追加的门槛：前者保证路由键可用，后者保证正文是可执行的操作序列而非散文。
function validateSkill(raw: string) {
  const errors: string[] = [];
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  const meta: Record<string, string> = {};
  if (m) for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, "");
  }
  const body = m ? raw.slice(m[0].length).trim() : raw.trim();
  const name = String(meta.name ?? ""), description = String(meta.description ?? "");
  if (!name) errors.push("缺少 name");
  else {
    if (name.length > 64) errors.push(`name 超过 64 字符 (${name.length})`); // skills.ts:95-97
    if (!/^[a-z0-9-]+$/.test(name)) errors.push("name 含非法字符（仅允许小写 a-z、0-9、连字符）"); // skills.ts:99-101
    if (name.startsWith("-") || name.endsWith("-")) errors.push("name 不应以连字符开头/结尾"); // skills.ts:103-105
    if (name.includes("--")) errors.push("name 不应包含连续连字符"); // skills.ts:107-109
  }
  if (!description.trim()) errors.push("description 必填"); // skills.ts:120-121
  else if (description.length > 1024) errors.push(`description 超过 1024 字符 (${description.length})`); // skills.ts:122-124
  if (description.trim() && !(/当/.test(description) && /时/.test(description) && /使用/.test(description)))
    errors.push("description 不是触发条件式（需含「当…时…使用」）"); // demo 追加门槛：路由匹配用
  const numbered = body.split(/\r?\n/).filter((l) => /^\s*\d+[.、)]\s*/.test(l)).length;
  const bulleted = body.split(/\r?\n/).filter((l) => /^\s*-\s+\S/.test(l)).length;
  const steps = Math.max(numbered, bulleted);
  if (steps < 3 || steps > 5) errors.push(`正文步骤规则为 ${steps} 条，要求 3~5 条`);
  return { errors, name, description, body, steps };
}

// LLM 常把文件内容包进 ``` 围栏——先剥掉再落盘，否则 frontmatter 解析会失败；这是对模型输出习惯的防御。
function stripFences(s: string): string {
  const m = s.match(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)```/);
  return (m ? m[1] : s).trim();
}

// 提炼 prompt 把两条书内纪律写死成要求：带来源的最小 diff（chapter9.md L126，每条规则标注"来源：轨迹#n"）
// 与输入材料决定规则内容（L138，只许从实际观察到的错误归纳，禁止发明轨迹中没有的规则）——
// 后者是防"规则过宽"的第一道闸：材料里只有格式失败，就只该提炼出格式/自检规则，而不是去改算法。
// 判定结果（数值对/格式对/解析候选）一并进材料：让提炼器看到"错在格式层"的证据，而不是只看到最终文本。
function buildExtractPrompt(failRuns: any[]): string {
  const traj = failRuns.map((r, i) => ({
    轨迹编号: i + 1, 任务输入: `计算 ${r.a} + ${r.b}`, 期望输出: String(r.sum), 实际输出: r.output || "(空)",
    判定: { 数值对: r.valueOk, 格式对: r.formatOk, 解析候选: r.detail },
    消息轨迹: r.messages.map((m: any) => m.role === "system"
      ? { role: "system", content: "(任务说明 system prompt，无 skills 块)" }
      : { role: m.role, content: m.content, ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c: any) => `${c.function.name}(${c.function.arguments})`) } : {}) }),
  }));
  return [
    "你是经验提炼器。下面是一个算术 Agent 在任务A上的失败运行轨迹（JSON）。任务A 的要求：计算 a+b，并以千位分隔符的整数字符串输出结果。",
    JSON.stringify(traj, null, 1),
    "请从失败原因归纳出一份可复用的 SKILL.md（带来源的最小 diff，chapter9.md L126：保留触发案例与修改理由）。要求：",
    "1) 以 --- frontmatter 开头：name 仅用小写字母/数字/连字符（不以 - 开头或结尾，无连续 --）；description 必须写成触发条件式（形如「当任务要求……输出……格式时使用」），供路由匹配。",
    "2) 正文为 3~5 条带编号的步骤规则，覆盖：先算出数值 → 按千位逐三位分组 → 用正则自检格式；每条规则末尾标注「来源：轨迹#n 的<具体环节>」。",
    "3) 规则内容必须来自上面轨迹中实际观察到的错误（输入材料决定规则内容），不要发明轨迹中没有的规则。",
    "4) 只输出 SKILL.md 文件内容本身（以 --- 开头），不要 markdown 代码块围栏，不要额外解释。",
  ].join("\n\n");
}

// 展示辅助：fmtRun 把一次运行压成一行可读摘要（失败原因分类随判定维度走），jsonl 追加式落盘保留完整证据链。
const fmtRun = (r: any) => {
  const why = r.output === "" ? "(无最终文本)" : !r.valueOk ? "数值错" : !r.formatOk ? "格式错（裸数字或分组错位）" : "通过";
  return `seed=${r.seed} a=${r.a} b=${r.b} 期望=${r.sum} 输出="${(r.output || "(空)").slice(0, 60)}" 数值${r.valueOk ? "✓" : "✗"} 格式${r.formatOk ? "✓" : "✗"} → ${why}`;
};
const rate = (n: number, d: number) => `${n}/${d} (${d ? Math.round((n / d) * 100) : 0}%)`;
const jsonl = (path: string, obj: any) => appendFileSync(path, JSON.stringify(obj) + "\n");

async function main() {
  mkdirSync(OUT, { recursive: true });
  // 先清空两个 jsonl（覆盖写空）：同一目录多次运行的产物不串档。
  writeFileSync(BASELINE_JSONL, "");
  writeFileSync(PHASE3_JSONL, "");

  // ---------- Phase1 基线：system prompt 不含 skills 块 ----------
  // 先 7~9 位跑 3 个种子：全对说明任务对模型太简单、没有失败轨迹就没有提炼材料——自动加宽到 10~12 位逼出失败；
  // 仍全对则启用预置失败轨迹并明确标注"使用预置"（对比表按真实运行原样报告，不把预置材料伪装成真实失败）。
  console.log("[1] Phase1 基线：system prompt 不含 skills 块，3 个种子（7~9 位随机数）");
  let rng = RNG7_9, baseline = await Promise.all(SEEDS.base.map((s) => runAgent(s, rng.lo, rng.hi, null)));
  for (const r of baseline) { console.log("    " + fmtRun(r)); jsonl(BASELINE_JSONL, { phase: "baseline", digits: "7-9", ...r }); }
  // 失败样本即提炼材料：Phase2 只喂失败轨迹（成功样本不进材料——材料越聚焦，规则越贴失败原因）。
  let fails = baseline.filter((r) => !r.success);
  if (fails.length === 0) {
    // 加宽重跑同样 3 个种子（9094-9096）：难度上去了，失败样本才可能出现。
    console.log("    3/3 全对 → 按规格自动加宽到 10~12 位再跑 3 次（种子 9094-9096）");
    rng = RNG10_12;
    baseline = await Promise.all(SEEDS.wide.map((s) => runAgent(s, rng.lo, rng.hi, null)));
    for (const r of baseline) { console.log("    " + fmtRun(r)); jsonl(BASELINE_JSONL, { phase: "baseline-widened", digits: "10-12", ...r }); }
    fails = baseline.filter((r) => !r.success);
  }
  // 基线小计：成功率按"数值对且格式对"计；数值/格式分开统计——基线失败类型的构成决定提炼方向。
  const bOk = baseline.filter((r) => r.success).length;
  const bVal = baseline.filter((r) => r.valueOk).length, bFmt = baseline.filter((r) => r.formatOk).length;
  let presetNote = "";
  if (fails.length === 0) {
    // 两轮全对才启用预置轨迹：预置是兜底不是默认——只有真实材料耗尽才动用，落盘时 phase 标记为 preset-failure-source。
    presetNote = "使用预置失败轨迹（基线两轮均无失败样本，改用仓库内预置的格式类失败轨迹提炼）";
    console.log("    " + presetNote);
    jsonl(BASELINE_JSONL, { phase: "preset-failure-source", digits: "7-9", ...PRESET_FAILURE }); // 带来源：提炼材料落盘
    fails = [PRESET_FAILURE];
  }
  console.log(`    基线成功率 ${rate(bOk, baseline.length)}（数值对 ${bVal}/${baseline.length}，格式对 ${bFmt}/${baseline.length}），失败样本 ${fails.length} 条`);

  // ---------- Phase2 失败轨迹 → LLM 提炼 SKILL.md ----------
  // 先落盘再校验：无论校验过不过，SKILL.md 原文都保留在 out/——失败的产物也是教学材料（可复盘哪里不合格）。
  console.log("[2] Phase2 将失败轨迹交给 LLM 提炼 SKILL.md（chapter9.md L134-142：失败轨迹提炼规则；L138 输入材料决定规则内容）");
  const ex = await chat([{ role: "user", content: buildExtractPrompt(fails) }], { maxTokens: 4000, temperature: 0.2 });
  const skillRaw = stripFences(String(ex.content ?? ""));
  writeFileSync(SKILL_PATH, skillRaw); // 先落盘保留产物，再校验
  console.log("    --- SKILL.md 全文 ---");
  console.log(skillRaw.split("\n").map((l) => "    " + l).join("\n"));
  console.log("    --- 校验结果（对齐 pi skills.ts:92-127）---");
  // 校验放在打印全文之后：读者先看到产物原文，再看程序化校验如何逐条把关（教学顺序=先产物后门槛）。
  const v = validateSkill(skillRaw);
  console.log(`    name="${v.name}" description长度=${v.description.length} 步骤数=${v.steps}`);
  if (v.errors.length > 0) {
    console.log("    校验未通过：" + v.errors.join("；"));
    console.log("    按规格报错退出（Phase1 基线产物已保留在 out/baseline.jsonl，SKILL.md 原文保留在 out/SKILL.md）");
    process.exit(1);
  }
  console.log("    校验通过：name/description/触发条件式/步骤数 均合格");
  // 校验通过才构建注入块：location 指向 out/SKILL.md——三行元数据里的 location 是"按需读正文"的入口。
  const block = skillsBlock(v.name, v.description, SKILL_PATH);

  // ---------- Phase3 注入 <available_skills> ----------
  // 难度取"最后基线轮"（加宽过就保持 10~12 位），与提炼失败样本的难度对齐——注入组题目难度若漂移，
  // 成功率变化就无法归因于 Skill。3 个新种子测"未参与提炼的新实例"（表 9-3 独立任务集收益行）。
  console.log("[3] Phase3 注入：system prompt 追加 <available_skills>（仅 name/description/location 元数据常驻，对照 pi skills.ts:374-385），匹配 description 时用 read_file 读正文");
  console.log(block.split("\n").map((l) => "    " + l).join("\n"));
  console.log(`    难度=最后基线轮（${rng === RNG10_12 ? "10~12 位" : "7~9 位"}）${presetNote ? "；预置失败轨迹本身为 7~9 位格式类失败" : "，与失败样本对齐"}，3 个新种子`);
  // 与 Phase1 同构的调用（同 runAgent、同 judge）：唯一差异是 skillBlock 非 null——单变量对照成立。
  const p3 = await Promise.all(SEEDS.inject.map((s) => runAgent(s, rng.lo, rng.hi, block)));
  for (const r of p3) {
    console.log(`    ${fmtRun(r)} 激活=${r.activated ? "✓ read了SKILL.md" : "✗"} 工具调用=${r.toolCalls.length}次`);
    jsonl(PHASE3_JSONL, { phase: "injected", digits: rng === RNG10_12 ? "10-12" : "7-9", ...r });
  }
  // 注入组小计：激活（读了 SKILL.md）与遵循（读了且答对）分开计数——两者相减就是"遵循层失败"的数量。
  const pOk = p3.filter((r) => r.success).length;
  const actN = p3.filter((r) => r.activated).length;
  const followN = p3.filter((r) => r.activated && r.success).length;

  // ---------- Phase4 前后对比表 ----------
  // 分层输出的意义（chapter9.md L329 的分步追问）：端到端分数只回答"结果好不好"；产物激活率与遵循成功率
  // 把"需要时能加载吗"与"加载后能照着做吗"拆开——激活率=1 而遵循<1 时，该修执行层而不是重写规则。
  console.log("[4] 前后对比（分层指标对应表9-3，chapter9.md L331-338）");
  // 五行指标各有独立证据源：端到端=judge 判定；激活率=工具调用记录里是否真读了 SKILL.md；
  // 遵循成功率=激活且判定通过；更新建议有效率以"提炼产物通过校验"作代理（本 demo 无独立验证者，见结尾差距行）；
  // 独立任务集收益=未参与提炼的新种子上的表现。
  const rows: [string, string, string][] = [
    ["端到端成功率", rate(bOk, baseline.length), rate(pOk, p3.length)],
    ["产物激活率（是否在正确场景 read 了 SKILL.md）", "—（无产物）", rate(actN, p3.length)],
    ["遵循成功率（激活后按规则执行=判定通过）", "—", rate(followN, actN)],
    ["更新建议有效率（代理：提炼产物通过校验并采纳）", "—", v.errors.length ? "0/1" : "1/1"],
    ["独立任务集收益（未参与提炼的新种子）", `基线 ${bOk}/${baseline.length}`, `注入后 ${pOk}/${p3.length}`],
  ];
  // 中文标签按全角空格补齐对齐：对比表要在终端里逐行可读。
  const w = Math.max(...rows.map((r) => r[0].length)) + 2;
  for (const [k, a, b] of rows) console.log("    " + k.padEnd(w, "　") + `基线=${a}  注入后=${b}`);
  if (presetNote) console.log(`    注意：${presetNote}；基线成功率按真实运行原样报告。`);
  // 分层归因的自动提示行：激活全成功但遵循有失败时，明确指向执行层——避免读者把锅扣给规则本身（L329 警告）。
  if (actN === p3.length && followN < actN)
    console.log("    激活率=1 但遵循成功率<1 → 指向「遵循层失败」（读了 SKILL.md 未照做），而非「规则错误」（表9-3 分步追问，chapter9.md L329）");
  console.log("    差距：本 demo 与 Pi 均为「写完即用」——无书 L309-356 的灰度/回归验证发布闭环，无 L375-384 的三道安全边界");
  console.log("demo 完成");
}

// 顶层兜底：无回退是规格决定（README"服务不可达时本 demo 无回退"）——保留 Phase1 基线产物是为了失败现场可复盘；
// 直接非 0 退出让调度方立刻知道服务不可用，而不是拿到一份来源混杂的降级对比表。
main().catch((e: any) => {
  console.error(`运行失败（LLM API 不可达或调用异常，无回退，按规格以非 0 退出；Phase1 基线产物已保留在 out/baseline.jsonl）：${e?.message ?? e}`);
  process.exit(1);
});
