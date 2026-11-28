// 06-events —— 同一批"处理中来件"在 steering/followUp 两种注入时序与 cancel/queued/parallel 三种处置下的不同命运
// 对齐 ai-agent-book/book/chapter6.md：§接入层 L154-174（统一事件信封）、§事件处理机制 L219-249（事件循环 L221、安全点 L227、三种策略 L233-241、路由 L245-247）
// pi 对照：pi/packages/agent/src/agent.ts:149-180,197-198,307-315；pi/packages/agent/src/agent-loop.ts:219-226,304,310-317
// 默认全脚本化不调 API；--live 用 LLM 三分类（失败/无 key → 回退规则并标注 [rule-fallback]）
//
// 机制地图（输出四段与代码的对应）：[1] 场景设置 → 本段常量 + 三种处置类型 + 路由规则表 + 双队列 + 事件工厂；
// [2] S1 时序对比 → simulate() 以 inject=steering/followUp 重放同一事件流，差异只在 queued 事件进哪条队列、何时被
// drain 进决策上下文（轮间安全点 vs run 末 follow-up run）；[3] S2 策略对比 → forced 字段把全部事件压成同一种处置，
// 观察中止成本/零重做/会话膨胀；[4] 去重检查 → 相同 dedupe_key 重发被挡（按键不按 id，chapter6.md:171）。

// --live 专用的本地 OpenAI 兼容网关三件套：默认路径从不读取（零 API 调用）；main() 检测到 --live 后 llmClassify
// 才用它们发请求，失败或无 key 逐事件回退 ROUTE_RULES——路由降级不改变演示的机制语义。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// 处置三态 = 三种处理策略的代码化（chapter6.md:233-241）：cancel 取消式（发停止信号、保存进度）、queued 队列式
// （等安全点、零重做）、parallel 并行（独立会话即时回答）；QueueMode 的两种 drain 粒度照 pi 的 PendingMessageQueue
// （pi/packages/agent/src/agent.ts:149-180）——教学上先固定"队列怎么放"，再看"何时放"（注入时序）。
type Disposition = "cancel" | "queued" | "parallel";
type QueueMode = "one-at-a-time" | "all"; // pi/packages/agent/src/agent.ts:149-180
// ---------- 统一事件信封（chapter6.md:156-166） ----------
interface Event {
  id: string;
  source: { type: string; sender: string; verified: boolean };
  dedupe_key: string; thread: string; kind: string; correlation: string[];
  content: { type: string; text: string }; raw_ref: string;
  reply: { via: string; target: string } | null;
  occurred_at: string; expires_at: string | null;
}

// ---------- 处置路由：确定性规则表（chapter6.md:245-247 的代码常量版） ----------
// 为什么默认用关键词规则而不是模型：规则零成本零时延，是书中「轻量级分类模型」建议的确定性下界
// （chapter6.md:249 点明逐条调模型的费用与时延代价）；--live 才换 LLM，且失败仍退回这张表——
// 路由判错的代价只是"多排队/多开会话"，不会让事件丢失。
const ROUTE_RULES: { keys: string[]; disp: Disposition }[] = [
  { keys: ["停", "我说错"], disp: "cancel" }, // 停止/纠错指令 → 取消式（chapter6.md:237）
  { keys: ["天气", "现在几点"], disp: "parallel" }, // 独立即时问句 → 并行（chapter6.md:241）
];
function routeByRule(text: string): Disposition {
  for (const r of ROUTE_RULES) if (r.keys.some((k) => text.includes(k))) return r.disp;
  return "queued"; // 其余 message → 当前任务的补充队列（chapter6.md:239/247）
}

// ---------- 双队列：照 pi/packages/agent/src/agent.ts:149-180 的 PendingMessageQueue ----------
// 为什么两条队列而不是一条：steering 要在轮间安全点整批 drain、与工具结果一起进决策（无中断地改口径）；
// followUp 必须等 agent 本来要停时才 drain 并开新 run（主工作完全不被打断）。两种注入时序的命运差异
// 全靠"进哪条队列"表达（pi/packages/agent/src/agent.ts:197-198 的双实例对应 demo 的 sq/fq）。
class PendingMessageQueue {
  mode: QueueMode;
  private msgs: Event[] = [];
  constructor(mode: QueueMode) { this.mode = mode; }
  enqueue(e: Event): void { this.msgs.push(e); }
  get size(): number { return this.msgs.length; }
  drain(): Event[] { // mode=all 一次取空；one-at-a-time 每次 1 条（pi agent.ts:165-175）
    const n = this.mode === "all" ? this.msgs.length : Math.min(1, this.msgs.length);
    const out = this.msgs.slice(0, n);
    this.msgs = this.msgs.slice(n);
    return out;
  }
}

// ---------- 事件工厂与固定事件流 ----------
// 固定时钟 T0 让 occurred_at 可复现；expires_at 一律 null——用户消息不填时效（chapter6.md:174：报价/验证码
// 这类才有截止时间），时效过滤是 06-backlog 的机制，这里只保留字段占位。
const T0 = Date.parse("2026-11-28T10:00:00+08:00");
const at = (min: number): string => new Date(T0 + min * 60000 + 8 * 3600000).toISOString().slice(0, 19) + "+08:00";
function mkEvent(id: string, text: string, tick: number, dedupeKey = `app:msg:${id}`): Event {
  return {
    id, dedupe_key: dedupeKey, thread: "app:conv:conv_88", kind: "user.input", // chapter6.md:245 的路由类型
    source: { type: "app_chat", sender: "user:u_5521", verified: true },
    correlation: ["task:整理销售数据"], content: { type: "text", text },
    raw_ref: `raw/2026-11-28/app/${id}.json`,
    reply: { via: "app_chat", target: "app:conv:conv_88" }, // 回复路径（chapter6.md:173）
    occurred_at: at(tick), expires_at: null, // 用户消息不填时效（chapter6.md:174：报价/验证码类才填）
  };
}
const ARRIVALS = [
  { tick: 2, id: "A1", text: "只看最近一个月" }, { tick: 3, id: "A2", text: "今天天气怎么样" }, { tick: 4, id: "A3", text: "报告用中文写" },
];
// parallel 处置的预置答案：并行会话完全旁路主任务——不进主决策上下文、主任务轮次不变，这就是对比表里
// parallel 列首见=「—(未进主决策)」的原因（chapter6.md:241）；代价是答案对主任务不可见，任务对齐让位给响应及时。
const PARALLEL_ANSWERS: Record<string, string> = {
  A1: "收到『最近一个月』偏好，已记录（主任务口径不变）", A2: "晴，22°C，适合外出", A3: "中文写作偏好已记录（当前主任务报告语言不受影响）",
};

// ---------- 展示辅助（按显示宽度对齐，CJK 记 2 列） ----------
const dW = (s: string): number => [...s].reduce((n, c) => n + ((c.codePointAt(0) ?? 0) > 0xff ? 2 : 1), 0);
const pad = (s: string, n: number): string => s + " ".repeat(Math.max(0, n - dW(s)));
const AW = 62; // 时间线"动作"列宽

// Cfg.forced 是 S2 的实验开关（null=按路由规则逐事件分类）；Class 是一次分类决策（tag 记 rule/llm 来源与理由）；
// Stat 聚合一个 run 的时间线行、轮数/run 数/会话数与每个事件的「首次被看见轮次/被打断工作最终状态」——
// 对比表的全部数据都从这里来。
interface Cfg { key: string; title: string; inject: "steering" | "followUp"; forced: Disposition | null }
interface Class { disp: Disposition; tag: string; reason?: string }
interface Stat {
  rows: string[]; rounds: number; runs: number; sessions: number; firstSeen: Map<string, string>; work: Map<string, string>;
}

// ---------- 单次 run 模拟：决策脚本按"已见消息"确定性分支 ----------
// 决策是按 stage 0/1/2（analyze_data→summarize→report）分支的确定性脚本，不是真模型：三种处置×两种时序的
// 全部差异因此只来自注入机制本身，不被模型措辞噪声污染；工具按 tick 推进，轮末即安全点（chapter6.md:227）。
async function simulate(cfg: Cfg, classify: (text: string) => Promise<Class>): Promise<Stat> {
  const rows: string[] = [];
  const firstSeen = new Map<string, string>();
  const work = new Map<string, string>();
  const seen: Event[] = []; // 已进入决策上下文的消息
  const seenKeys = new Set<string>(); // dedupe_key 去重（chapter6.md:171）
  const answered = new Set<string>();
  const sq = new PendingMessageQueue("all"); // steering 队列（亦支持 one-at-a-time，pi agent.ts:255 默认即后者）
  const fq = new PendingMessageQueue("all"); // followUp 队列
  const arrivals = ARRIVALS.map((a) => ({ ...a, ev: mkEvent(a.id, a.text, a.tick) }));
  let ai = 0, tick = 0, round = 0, runs = 1, sessions = 1, stage = 0, grace = 0;
  let roundsUsed = 0; // 真实轮数 = 「决策并启动工具」的次数
  // aborted/reconfirmed 记 cancel 的两段命运：中止后先开 grace=2 的整理窗口（窗口内到件全部进入决策上下文），
  // 再以 re_analyze 接替并重新确认任务（chapter6.md:237「保存已完成消息、工具状态与取消回执…重新确认任务」）；
  // followUpRun 标记是否已进入 run2；scope/lang 是 A1/A3 写入的偏好，重新确认时才生效。
  let aborted = false, reconfirmed = true, followUpRun = false, finished = false;
  let scope = "全量", lang = "英文（默认）";
  let tool: null | { name: string; total: number; done: number; result: string; abortPending: boolean; cancelledBy: string | null } = null;
  const lbl = () => (followUpRun ? `轮F${round}` : `轮${round}`);
  const row = (act: string, ev = "-") => rows.push(`${pad("t" + tick, 4)} ${pad(act, AW)} ${ev}`);
  const startTool = (name: string, total: number, result: string) => {
    tool = { name, total, done: 0, result, abortPending: false, cancelledBy: null };
  };
  // 安全点只做一件事：steering 队列整批 drain 并与工具结果同轮交给决策——S1a 的「无中断：analyze_data 完整 5/5」
  // 就是这条路径；followUp 绝不在这里 drain（必须等 stage===3，见下）。
  function endRound(): void { // 轮结束 → 安全点（chapter6.md:227）；steering 在此 drain（chapter6.md:239）
    if (cfg.inject === "steering" && sq.size > 0) {
      const d = sq.drain();
      const ids = d.map((e) => e.id).join(",");
      row(`安全点: drain steering 队列(all) → [${ids}] 与工具结果一起交给决策`, ids);
      seen.push(...d);
      for (const e of d) work.set(e.id, "无中断：analyze_data 完整5/5（排队至安全点才被看见）");
    }
  }
  // 执行器协作取消的最小粒度是 tick（chapter6.md:229 ctx.Done() 类比）：abortPending 只在当前 tick 完成后才检查，
  // 所以停止信号永远要多跑完一个 tick——S2a 的「中止于 2/5」就是这条边界造出来的（更早的中止需要抢占式取消）。
  function advanceTool(): void { // 推进一个 tick；完成或中止都结束本轮 → 安全点
    const t = tool!;
    t.done++;
    row(`${t.name} ${t.done}/${t.total}`);
    if (t.done >= t.total) {
      row(`${t.name} 完成 → 「${t.result}」`);
      stage = t.name === "report" ? 3 : stage + 1;
      tool = null;
      endRound();
    } else if (t.abortPending) { // 执行器完成当前 tick 后响应停止信号（chapter6.md:229 ctx.Done() 类比）
      row(`停止信号生效 → ${t.name} 中止于 ${t.done}/${t.total}（保存已完成消息与工具进度, chapter6.md:237）`, t.cancelledBy ?? "-");
      work.set(t.cancelledBy ?? "-", "analyze_data 中止于2/5（进度保存）→ re_analyze 3/3 接替");
      aborted = true; reconfirmed = false;
      tool = null; grace = 2; // 取消后的整理窗口：让窗口内到件全部进入决策上下文后再统一重新确认
      endRound();
    }
  }
  // 到件三步：dedupe_key 去重（chapter6.md:171）→ 定处置（forced 或路由/LLM）→ 按处置改任务命运。
  // cancel 让新事件立即进决策上下文并可能打断在跑工具；queued 只入队；parallel 旁路主任务——
  // 三种处置对"主任务要不要让路"的回答截然不同。
  async function handleArrival(e: Event): Promise<void> {
    if (seenKeys.has(e.dedupe_key)) { row(`到达 → dropped duplicate (dedupe_key=${e.dedupe_key})`, e.id); return; }
    seenKeys.add(e.dedupe_key);
    let disp: Disposition, tag: string;
    if (cfg.forced) { disp = cfg.forced; tag = "forced"; }
    else { const c = await classify(e.content.text); disp = c.disp; tag = c.reason ? `${c.tag}:${c.reason}` : c.tag; }
    if (disp === "cancel") {
      if (tool && !tool.abortPending && tool.done < tool.total) {
        tool.abortPending = true; tool.cancelledBy = e.id;
        seen.push(e); // 新事件随后进入决策上下文（chapter6.md:237）
        row(`到达 → cancel[${tag}] → 发停止信号；新事件进入决策上下文（chapter6.md:229/237）`, e.id);
      } else {
        seen.push(e);
        row(`到达 → cancel[${tag}] → 无在跑工具 → 直接进入决策上下文`, e.id);
        work.set(e.id, "无在跑工具可中止（analyze_data 已中止于2/5）");
      }
    } else if (disp === "queued") {
      (cfg.inject === "steering" ? sq : fq).enqueue(e);
      row(`到达 → queued[${tag}] → ${cfg.inject} 队列，等下一安全点（chapter6.md:239）`, e.id);
    } else {
      sessions++;
      row(`到达 → parallel[${tag}] → 独立会话#${sessions} 立即回答: ${PARALLEL_ANSWERS[e.id]}`, e.id);
      work.set(e.id, "无中断（并行会话即时回答，主任务不受影响）");
    }
  }
  // 主循环=事件循环（chapter6.md:221）：每 tick 取事件 → 有工具则推进一格 → 有整理窗口则等待 → 否则决策。
  while (!finished) {
    if (tick > 40) throw new Error("tick 超限（脚本逻辑错误）");
    tick++;
    while (ai < arrivals.length && arrivals[ai].tick === tick) { await handleArrival(arrivals[ai].ev); ai++; } // 事件循环：取事件（chapter6.md:221）
    if (tool) { advanceTool(); continue; }
    if (grace > 0) { grace--; row("安全点等待: 整理已完成消息与工具进度，准备重新确认任务"); continue; }
    // ---- 决策（chapter6.md:221：取事件 → 更新任务状态 → 决策） ----
    round++;
    if (seen.some((e) => e.id === "A1")) scope = "最近一个月";
    if (seen.some((e) => e.id === "A3")) lang = "中文";
    const seenIds = seen.map((e) => e.id).join(",") || "（无）";
    const parts: string[] = [];
    const a2 = seen.find((e) => e.id === "A2" && !answered.has(e.id));
    if (a2) { answered.add(a2.id); parts.push("经 reply 路由顺带回复 A2: 晴，22°C"); }
    if (stage === 0) {
      roundsUsed++;
      if (aborted && !reconfirmed) {
        reconfirmed = true;
        parts.push(`重新确认任务（范围=${scope}←A1, 报告语言=${lang}←A3）→ re_analyze(共3tick)`);
        startTool("re_analyze", 3, `${scope}分析`);
      } else {
        parts.push(`分析范围=${scope} → analyze_data(共5tick)`);
        startTool("analyze_data", 5, "近三个月全量");
      }
    } else if (stage === 1) {
      roundsUsed++;
      parts.push(`汇总范围=${scope}${followUpRun ? "（基于 run1 全量分析过滤）" : ""} → summarize(共2tick)`);
      startTool("summarize", 2, `${scope}摘要${followUpRun ? "(重)" : ""}`);
    } else if (stage === 2) {
      roundsUsed++;
      parts.push(`报告语言=${lang} → report(共2tick)`);
      startTool("report", 2, `${lang}报告${followUpRun ? "(重)" : ""}`);
    } else { // stage===3：本 run 已无工作 → agent would stop（pi agent-loop.ts:310）
      // agent 本来要停，followUp 队列此刻才 drain 并开启 run2（pi/packages/agent/src/agent-loop.ts:310-317）——
      // S1b 全程「已见[（无）]」的根源：queued 事件躺在 fq 里直到 run1 三轮全部结束。
      const d = fq.drain();
      if (!followUpRun && d.length > 0) { // followUp 注入时序：主 run 全部轮结束后才处理（pi agent-loop.ts:310-317）
        const ids = d.map((e) => e.id).join(",");
        row(`run1 结束 → drain followUp 队列 → [${ids}] 启动 follow-up run`, ids);
        seen.push(...d);
        for (const e of d) work.set(e.id, "无中断：主run按全量3轮跑完，follow-up run 重新汇总");
        followUpRun = true; round = 0; stage = 1; runs = 2; aborted = false;
        continue;
      }
      finished = true;
      continue;
    }
    // 本轮决策结束后登记首见轮次：对比表的「首见」列（steering=轮2 vs followUp=轮F1）由此得出——
    // 事件"被看见"的时点不是到达时，而是它进入决策上下文的那一轮。
    for (const e of seen) if (!firstSeen.has(e.id)) firstSeen.set(e.id, lbl());
    row(`[run${followUpRun ? 2 : 1}·${lbl()}] 决策: 已见[${seenIds}] → ${parts.join("；")}`);
    if (tool) advanceTool(); // 决策与其工具的首个 tick 同 tick（「轮」=一次决策+其工具执行完毕）
  }
  return { rows, rounds: roundsUsed, runs, sessions, firstSeen, work };
}

// ---------- 输出 ----------
// printRun 打单 run 时间线+汇总；printTable 把多个 run 并排成「事件 × 首见轮次/被打断工作最终状态」——
// 教学结论（steering=轮2 vs followUp=轮F1、cancel 中止 2/5、parallel 首见全为—）直接从这张表读出。
function printRun(cfg: Cfg, st: Stat): void {
  console.log(`\n─── ${cfg.title} ───`);
  console.log(`${pad("tick", 4)} ${pad("动作", AW)} 事件`);
  for (const r of st.rows) console.log(r);
  const extra = st.sessions > 1 ? `（主会话 + ${st.sessions - 1} 个并行会话）` : "（仅主会话）";
  console.log(`run 汇总: 轮数=${st.rounds} | run数=${st.runs} | 会话数=${st.sessions}${extra}`);
}
function printTable(title: string, cols: { label: string; st: Stat }[], ids: string[]): void {
  console.log(`\n${title} —— 事件 × 首次被决策看见的轮次 / 被打断工作的最终状态`);
  const w1 = 15, w2 = 52;
  let head = pad("事件", 5);
  for (const c of cols) head += `| ${pad(c.label + " 首见", w1)} | ${pad(c.label + " 被打断工作的最终状态", w2)}`;
  console.log("  " + head);
  for (const id of ids) {
    let line = pad(id, 5);
    for (const c of cols) line += `| ${pad(c.st.firstSeen.get(id) ?? "—(未进主决策)", w1)} | ${pad(c.st.work.get(id) ?? "—", w2)}`;
    console.log("  " + line);
  }
  console.log("  统计: " + cols.map((c) => `${c.label}: run数=${c.st.runs}, 会话数=${c.st.sessions}, 轮数=${c.st.rounds}`).join("；"));
}

// ---------- --live：LLM 三分类（chapter6.md:245-247 建议的轻量分类） ----------
// 解析故意宽松（正则截取首个 {...}）+ disposition 白名单校验：LLM 输出不可信，任何不合规格的响应都抛错，
// 由调用方 catch 后回退规则表；temperature=0 + max_tokens=120 压成本与时延（chapter6.md:249 的费用权衡）。
let llmReason = "";
async function llmClassify(text: string): Promise<Disposition> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL, temperature: 0, max_tokens: 120,
      messages: [
        { role: "system", content: '你是事件处置路由器（chapter6.md:245-247）。主任务「整理销售数据」运行中。对到达的用户消息三选一：cancel=停止/纠错当前任务；queued=对当前任务的补充说明，排队等安全点；parallel=与主任务独立的即时问题，另开会话回答。只输出JSON：{"disposition":"cancel|queued|parallel","reason":"一句话"}' },
        { role: "user", content: text },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: any = await res.json();
  const txt: string = data.choices?.[0]?.message?.content ?? "";
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`输出无 JSON: ${txt.slice(0, 60)}`);
  const p = JSON.parse(m[0]) as { disposition?: string; reason?: string };
  if (p.disposition !== "cancel" && p.disposition !== "queued" && p.disposition !== "parallel") throw new Error(`非法处置: ${p.disposition}`);
  llmReason = p.reason ?? "";
  return p.disposition;
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  console.log(`[1] 场景设置${live ? "（--live：LLM 为每个事件三分类，失败回退规则 [rule-fallback]）" : "（全脚本化：不调用任何 API，处置按内置规则表路由）"}`);
  console.log("  主任务「整理销售数据」计划 3 轮：轮1 analyze_data(5tick→「近三个月全量」) → 轮2 summarize → 轮3 report；「轮」=一次决策+其工具执行完毕\n  主循环=事件循环（chapter6.md:221）：取事件→更新任务状态→决策→按 tick 执行工具→下一安全点（chapter6.md:227）");
  console.log("  事件信封字段（chapter6.md:156-166）: id/source{type,sender,verified}/dedupe_key/thread/kind/correlation/content/raw_ref/reply/occurred_at/expires_at\n  事件流（所有子场景复用）: A1@t2「只看最近一个月」 A2@t3「今天天气怎么样」 A3@t4「报告用中文写」");
  console.log("  路由规则表（chapter6.md:245-247 确定性版）: " + ROUTE_RULES.map((r) => `含「${r.keys.join("/")}」→${r.disp}`).join("；") + "；其余 message→queued\n  双队列 PendingMessageQueue（pi/packages/agent/src/agent.ts:149-180），drain 模式=all（亦支持 one-at-a-time）");
  console.log("  注入时序: steering=轮间安全点 drain 并与工具结果一起交给决策（chapter6.md:239; pi agent-loop.ts:219-226,304）；followUp=主 run 全部轮结束后 drain 并启动后续 run（pi agent-loop.ts:310-317）");
  // classify 按"消息文本"缓存：同文本只分类一次——--live 限流重跑或同文本重发时不产生重复调用，
  // 规则模式也保证同文本同处置（分类函数本身是纯的，缓存只是省调用）。
  const cache = new Map<string, Class>();
  const classify = async (text: string): Promise<Class> => {
    const hit = cache.get(text);
    if (hit) return hit;
    let out: Class;
    if (!live) out = { disp: routeByRule(text), tag: "rule" };
    else {
      try { out = { disp: await llmClassify(text), tag: "llm", reason: llmReason }; }
      catch (err) {
        out = { disp: routeByRule(text), tag: "rule-fallback" };
        console.log(`  [rule-fallback] LLM 分类失败（${(err as Error).message}）→ 回退内置规则`);
      }
    }
    cache.set(text, out);
    return out;
  };
  console.log("\n[2] S1 时序对比：同一事件流分别按 steering / followUp 注入（处置按规则路由）");
  const s1aCfg: Cfg = { key: "S1a-steering", title: "S1a · steering 注入：queued 事件在轮间安全点 drain 并与工具结果一起交给决策（chapter6.md:239）", inject: "steering", forced: null };
  const s1bCfg: Cfg = { key: "S1b-followUp", title: "S1b · followUp 注入：queued 事件在主 run 全部轮结束后才 drain 并启动 follow-up run（pi agent-loop.ts:310-317）", inject: "followUp", forced: null };
  const s1a = await simulate(s1aCfg, classify); printRun(s1aCfg, s1a);
  const s1b = await simulate(s1bCfg, classify); printRun(s1bCfg, s1b);
  printTable("S1 对比表（同一批 3 事件 × 两种注入时序）", [{ label: s1aCfg.key, st: s1a }, { label: s1bCfg.key, st: s1b }], ["A1", "A2", "A3"]);
  console.log("\n[3] S2 策略对比：同一事件流全部强制走同一种处置");
  const s2Cfgs: Cfg[] = [
    { key: "S2a-cancel", title: "S2a · 强制 cancel：发停止信号中止当前工具（chapter6.md:237）", inject: "steering", forced: "cancel" },
    { key: "S2b-queued", title: "S2b · 强制 queued：一律进队列等下一安全点（chapter6.md:239）", inject: "steering", forced: "queued" },
    { key: "S2c-parallel", title: "S2c · 强制 parallel：一律另开会话立即回答（chapter6.md:241）", inject: "steering", forced: "parallel" },
  ];
  const s2: { label: string; st: Stat }[] = [];
  for (const c of s2Cfgs) { const st = await simulate(c, classify); printRun(c, st); s2.push({ label: c.key, st }); }
  printTable("S2 对比表（同一批 3 事件 × 三种处置）", s2, ["A1", "A2", "A3"]);
  // 去重演示独立于 simulate：重发事件的 id 可以不同（A1-resend），dedupe_key 相同即被挡——用户对话只按
  // 客户端消息 ID 去重，"两次说退款"是两条消息（chapter6.md:171）；与传输层重投（06-ingress 的 ②⑥）语义不同。
  console.log("\n[4] 去重检查：A1 以相同 dedupe_key 重发一次（chapter6.md:171：用户对话按客户端消息 ID 去重）");
  const q = new PendingMessageQueue("all");
  const keys = new Set<string>();
  const inject = (e: Event) => {
    if (keys.has(e.dedupe_key)) console.log(`  注入 ${pad(e.id, 10)} dedupe_key=${e.dedupe_key} → dropped duplicate`);
    else { keys.add(e.dedupe_key); q.enqueue(e); console.log(`  注入 ${pad(e.id, 10)} dedupe_key=${e.dedupe_key} → accepted 入队（队列现有 ${q.size} 条）`); }
  };
  inject(mkEvent("A1", "只看最近一个月", 2));
  inject(mkEvent("A1-resend", "只看最近一个月", 2, "app:msg:A1")); // 相同 dedupe_key 重发
  console.log("\ndemo 完成");
}
main().catch((e: unknown) => { console.error("[错误]", e); process.exit(1); });
