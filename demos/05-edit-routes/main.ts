// 05-edit-routes —— 编辑三路线消歧：old/new 唯一匹配、快照行号批量、首尾锚点
// 出处：ai-agent-book/book/chapter5.md L305-335（§Coding Agent 中的文件编辑工具）
// 机制对照：pi/packages/coding-agent/src/core/tools/edit-diff.ts:290-404、edit.ts:18-38/147/186-201
// 无 LLM、无网络：请求序列内置，全程确定性；所有文件操作限制在本 demo 的 sandbox/ 内。
// 机制地图：[1] 夹具（两份含歧义的文件）→ [2] 定位辅助（出现位置→行号换算）→ [3] 路线一 editor-unique
// （唯一原文匹配）→ [4] 路线二 editor-lines（同一初始快照的行号区间）→ [5] 路线三 editor-anchor（首尾锚点）
// → [6] unified diff（LCS，先算差异再落盘）→ [7] 运行器 + R1-R6 六个请求剧本 → [8] 三路线对比表。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SANDBOX = join(import.meta.dirname, "sandbox");
const CONF_PATH = join(SANDBOX, "services.conf");
const CODE_PATH = join(SANDBOX, "code.js");
const REL_CONF = "sandbox/services.conf";
const REL_CODE = "sandbox/code.js";

// 夹具 1：services.conf（15 行，仿 chapter5.md L317：[download]/[upload] 两小节各有一处 timeout = 30）
// 两处相同的 "timeout = 30" 是刻意埋的歧义：唯一匹配路线必须"看到"两处才肯动手（L315），
// 它考的是"定位信息不足时工具敢不敢拒绝"；R1 用裸设置行、R2 补上小节标题，同一文件的两次对照。
const SERVICES_CONF = [
  "# services.conf — download 与 upload 两个服务共用同一个超时配置（仿 chapter5.md L317）", "", "[download]",
  "timeout = 30", "endpoint = https://mirror.example.com/pull", "concurrency = 4", "retries = 3", "",
  "[upload]", "timeout = 30", "endpoint = https://mirror.example.com/push", "concurrency = 2", "retries = 5", "",
  "# 目标：仅把 download 小节的超时改成 60（书中例子：小节标题+设置行一起作为旧字符串）",
].join("\n") + "\n";

// 夹具 2：code.js（31 行；"const MAX = 3;" 与 "return delay;" 在两个函数中各出现一次，供锚点歧义）
// 同一函数体片段复制两份，考的是锚点路线的"先后顺序 + 唯一组合"检查（L331）：R5 只给片段锚点
// 得到两组候选被拒；R6 加上函数名做首锚点后组合唯一——锚点粒度决定消歧能力，不必改工具本身。
const CODE_JS = [
  "// retry helpers — upload/download 两个函数里各有一份相同片段（供锚点歧义演示）", "const MAX_DELAY = 4000;", "",
  "function uploadRetry() {", "  const MAX = 3;", "  let delay = 100;", "  let attempts = 0;",
  "  while (delay < MAX_DELAY) {", '    log("retrying upload", delay);', "    delay *= 2;", "    attempts += 1;", "  }",
  "  if (attempts > MAX) {", "    return delay;", "  }", "  return -1;", "}", "",
  "function downloadRetry() {", "  const MAX = 3;", "  let delay = 100;", "  let attempts = 0;",
  "  while (delay < MAX_DELAY) {", '    log("retrying download", delay);', "    delay *= 2;", "    attempts += 1;", "  }",
  "  return delay;", "}", "", "main();",
].join("\n") + "\n";

// 内置请求参数（脚本写死，非模型生成）
// R2-R6 逐字对应 README「会得到什么结果」的六个请求。R4A/R4B/R6_NEW 把"对应哪个初始快照区间"
// 写进替换文本，替换落盘后仍在文件里可追溯——REJECT 的请求不落盘，ACCEPT 的请求其来源可在最终文件里对号。
const R2_OLD = "[download]\ntimeout = 30";
const R2_NEW = "[download]\ntimeout = 60";
const R4A = "const MAX_DELAY = 8000; // R4a: 按初始快照第 2-3 行替换\n";
const R4B = "  let delay = 50; // R4b: 按初始快照第 6-8 行替换\n  let attempts = 0;\n  while (delay < MAX_DELAY) {";
const R5_TAIL = "  return delay;";
const R6_HEAD = "function downloadRetry() {\n  const MAX = 3;";
const R6_NEW = [
  "function downloadRetry() {", "  const MAX = 3;", "  let delay = 50; // R6: 初始退避减半", "  let attempts = 0;",
  "  while (delay < MAX_DELAY) {", "    delay *= 2; // R6: 去掉逐次日志", "    attempts += 1;", "  }", "  return delay;",
].join("\n");

type Verdict = { ok: true; content: string; note: string } | { ok: false; message: string; detail?: string };

// 三条路线共用的定位辅助：occurrenceOffsets 找出子串的全部出现位置，lineOfOffset 把字符偏移
// 换算成行号——所有拒绝诊断都带"第 N 行"（chapter5.md L315：无匹配或多处匹配时返回位置与
// 诊断），让模型能直接回答"下一次请求该怎么改"，而不是拿到一句干巴巴的 failed。
function occurrenceOffsets(content: string, needle: string): number[] {
  const out: number[] = [];
  let pos = content.indexOf(needle);
  while (pos !== -1) { out.push(pos); pos = content.indexOf(needle, pos + needle.length); }
  return out;
}

// lineOfOffset 数换行符得行号、positionsLine 拼出"第 N 行、第 M 行"的诊断短语——三条路线的
// 拒绝文案共用这一套，保证诊断口径一致（L315）。
function lineOfOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

const positionsLine = (content: string, offsets: number[]): string =>
  offsets.map((o) => `第 ${lineOfOffset(content, o)} 行`).join("、");

// ---- 路线一 editor-unique：old → new，唯一匹配（edit-diff.ts:290-404 的确定性子集）----
// 失败模式清单：old 为空（edit-diff.ts:318-323）/ 匹配 0 处（:302-304）/ 匹配多处（:313-315）/
// 两两区间重叠（:384-393）/ 替换后内容不变（:331）——五种情况全部整批拒绝、文件一个字节不动。
// 代价是 old_string 要带足上下文（L319：删大段代码时参数会很长，空格、换行和引号的细小差异
// 也影响匹配）；换来的是确定性：要么逐字落盘，要么带着行号诊断失败（L333：原文定位明确，
// 失败原因容易解释，差异也便于复核）。
type TextEdit = { old: string; new: string };

function editorUnique(path: string, original: string, edits: TextEdit[]): Verdict {
  for (let i = 0; i < edits.length; i++) {
    if (edits[i].old.length === 0) return { ok: false, message: `edits[${i}].oldText must not be empty in ${path}.` }; // edit-diff.ts:318-323
  }
  // 所有 old 都对同一份原文匹配，不是增量匹配（edit-diff.ts:334-341 注释语义）
  // 若按"第 i 条对第 i-1 条的结果"增量匹配，前面的编辑会改写后面 old_string 依赖的原文，
  // 一次请求内部自相矛盾；对同一份原文匹配则每条 old 语义互不干扰，全部唯一命中后才一次性替换。
  const matched: { idx: number; start: number; len: number }[] = [];
  for (let i = 0; i < edits.length; i++) {
    const hits = occurrenceOffsets(original, edits[i].old);
    if (hits.length === 0) {
      return { // edit-diff.ts:302-304 文案逐字
        ok: false,
        message: `Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
        detail: `edits[${i}].old 匹配 0 处，文件保持原样`,
      };
    }
    if (hits.length > 1) {
      return { // edit-diff.ts:313-315 文案逐字
        ok: false,
        message: `Found ${hits.length} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
        detail: `匹配位置: ${positionsLine(original, hits)}（chapter5.md L315：无匹配或多处匹配时返回位置与诊断）`,
      };
    }
    matched.push({ idx: i, start: hits[0], len: edits[i].old.length });
  }
  // 重叠检查在替换前做：两条编辑命中相邻/相交区域时，先后应用的结果依赖应用顺序——
  // 与其猜模型意图，不如整批拒绝、让模型合并成一条编辑（edit-diff.ts:384-393 的严格重叠判定）。
  matched.sort((a, b) => a.start - b.start);
  for (let k = 1; k < matched.length; k++) {
    const prev = matched[k - 1], cur = matched[k];
    if (prev.start + prev.len > cur.start) {
      return { // edit-diff.ts:389-391 文案逐字
        ok: false,
        message: `edits[${prev.idx}] and edits[${cur.idx}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
        detail: `重叠起点: edits[${prev.idx}] 第 ${lineOfOffset(original, prev.start)} 行、edits[${cur.idx}] 第 ${lineOfOffset(original, cur.start)} 行`,
      };
    }
  }
  // 倒序应用：从后往前替换，前面匹配的偏移不受后面替换长度变化的影响——省掉"每替换一次
  // 重算全部偏移"的复杂度（edit-diff.ts:337-338 同款技巧；路线二的行号应用也靠这一招）。
  let content = original;
  for (let k = matched.length - 1; k >= 0; k--) { // 按匹配位置倒序应用，偏移保持稳定（edit-diff.ts:337-338）
    const m = matched[k];
    content = content.slice(0, m.start) + edits[m.idx].new + content.slice(m.start + m.len);
  }
  if (content === original) return { ok: false, message: `No changes made to ${path}. The replacements produced identical content.` }; // edit-diff.ts:331
  return { ok: true, content, note: `每个 old 对同一份原文唯一命中（非增量匹配）；按匹配位置倒序应用，偏移稳定（edit-diff.ts:337-338）` };
}

// ---- 路线二 editor-lines：同一初始快照的行号区间（chapter5.md L321-323）----
// 失败模式与代价：行号绑定"读取时的版本"（L321）——文件一旦被其他调用改动，旧行号指向的内容
// 可能已变；工具的对策是把全部区间钉在同一份初始快照上校验（越界即拒），并要求两两不相交
// （重叠即整批拒绝、不做部分应用，L323）。换来的是参数量骤降：4 个整数就定位一段，删大段代码
// 不必把原文整段抄进参数——与 L319 的 unique 路线代价互为镜像。
type LineRange = { start: number; end: number; replacement: string };

function editorLines(path: string, snapshot: string, ranges: LineRange[]): Verdict {
  const lines = snapshot.split("\n");
  const realCount = snapshot.endsWith("\n") ? lines.length - 1 : lines.length;
  for (const [i, r] of ranges.entries()) {
    if (!Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 1 || r.end < r.start || r.end > realCount) {
      return { ok: false, message: `range[${i}] (${r.start}-${r.end}) is out of bounds for ${path} (initial snapshot has ${realCount} lines). All line numbers must reference the same initial snapshot (chapter5.md L323).` };
    }
  }
  const sorted = ranges.map((r, i) => ({ ...r, i })).sort((a, b) => a.start - b.start);
  for (let k = 1; k < sorted.length; k++) {
    const prev = sorted[k - 1], cur = sorted[k];
    if (prev.end >= cur.start) {
      const lo = cur.start, hi = Math.min(prev.end, cur.end);
      const shared = lo === hi ? `第 ${lo} 行` : `第 ${lo}-${hi} 行`;
      return { ok: false, message: `range[${prev.i}] (lines ${prev.start}-${prev.end}) and range[${cur.i}] (lines ${cur.start}-${cur.end}) overlap in ${path} (共享 ${shared}). Batch line edits must reference disjoint ranges of the same initial snapshot — rejected as a whole, no partial apply (chapter5.md L323).` };
    }
  }
  // 应用阶段从大到小：先改靠后的行，靠前的行号不受影响——"全部行号基于初始快照"才不会被
  // 自己前面的替换破坏（R4 的区间 [6,8] 不因 [2,3] 先生效而漂移的原因）。
  const out = [...lines];
  for (const r of [...sorted].sort((a, b) => b.start - a.start)) {
    out.splice(r.start - 1, r.end - r.start + 1, ...r.replacement.split("\n")); // 行号从大到小一次应用
  }
  return {
    ok: true, content: out.join("\n"),
    note: `${ranges.length} 个区间全部基于同一初始快照（${realCount} 行）；倒序应用，第二个行号基于初始快照仍正确（chapter5.md L323）`,
  };
}

// ---- 路线三 editor-anchor：首尾锚点（chapter5.md L329-331）----
// 失败模式：head/tail 各自可能匹配多处、head→tail 组合可能不止一种、tail 还可能出现在 head 之前
// ——三层检查（各自至少命中 → head 在 tail 前 → 组合唯一）全过才动手，任何一层不过就报位置。
// 它介于 unique 与 lines 之间：不必抄整段原文（L329"减少需要重复输出的原文"），也不承担行号的
// 版本绑定，代价是多候选时仍要模型补上下文（L331）。demo 的配对取"每个 head 配其后最近的 tail"
// 这一简化策略，嵌套锚点的跨组组合不参与候选（README「学习到了什么」末条）。
type AnchorEdit = { head: string; tail: string; new: string };

function editorAnchor(path: string, content: string, edit: AnchorEdit): Verdict {
  const headHits = occurrenceOffsets(content, edit.head);
  const tailHits = occurrenceOffsets(content, edit.tail);
  if (headHits.length === 0 || tailHits.length === 0) {
    return {
      ok: false,
      message: `Anchor edit failed in ${path}: head matched ${headHits.length} time(s), tail matched ${tailHits.length} time(s).`,
      detail: `head 位置: ${headHits.length ? positionsLine(content, headHits) : "无"}；tail 位置: ${tailHits.length ? positionsLine(content, tailHits) : "无"}`,
    };
  }
  const candidates: { headLine: number; tailLine: number }[] = []; // 每个 head 配其后最近的 tail：先检查先后顺序（L331）
  const seen = new Set<string>();
  for (const h of headHits) {
    const t = tailHits.find((x) => x > h);
    if (t === undefined || seen.has(`${h}:${t}`)) continue;
    seen.add(`${h}:${t}`);
    candidates.push({ headLine: lineOfOffset(content, h), tailLine: lineOfOffset(content, t) });
  }
  if (candidates.length === 0) {
    return { ok: false, message: `Anchor edit failed in ${path}: no combination with head before tail.`, detail: `head 位置: ${positionsLine(content, headHits)}；tail 位置: ${positionsLine(content, tailHits)}（tail 均不在任何 head 之后）` };
  }
  if (candidates.length > 1) {
    // 只有一处区间符合条件才动手；多处就把位置告诉模型（chapter5.md L331）
    return {
      ok: false,
      message: `Found ${candidates.length} head→tail combinations in ${path}; only proceed when exactly one region matches — report positions and ask the model for more context (chapter5.md L331).`,
      detail: `候选区间: ${candidates.map((c) => `(第 ${c.headLine} 行 → 第 ${c.tailLine} 行)`).join("、")}`,
    };
  }
  const c = candidates[0];
  const lines = content.split("\n");
  lines.splice(c.headLine - 1, c.tailLine - c.headLine + 1, ...edit.new.split("\n")); // 默认含首尾锚点整段替换
  return { ok: true, content: lines.join("\n"), note: `唯一组合：第 ${c.headLine} 行 → 第 ${c.tailLine} 行，含首尾锚点整段替换（chapter5.md L329/L331）` };
}

// ---- 简易 unified diff（LCS，context=4，对齐 edit-diff.ts:409 默认上下文行数）----
// 每次 ACCEPT 都先算 diff 再落盘（对应 edit.ts:186-201 的"先 diff 再写"次序）：打印出来的是
// "这次编辑到底改了哪几行"——差异可复核（L333）是三条路线共同押注的验收方式；REJECT 不写盘，
// 所以 diff 只展示被接受的改动。LCS 求最长公共子序列得到最小编辑脚本，context=4 给每处改动
// 保留前后文便于人眼定位。
function unifiedDiff(label: string, before: string, after: string, context = 4): string {
  const a = before.split("\n"), b = after.split("\n");
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  type Op = { t: "eq" | "del" | "ins"; ai: number; bi: number; text: string };
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { ops.push({ t: "eq", ai: i, bi: j, text: a[i] }); i++; j++; }
    else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { ops.push({ t: "del", ai: i, bi: j, text: a[i] }); i++; }
    else { ops.push({ t: "ins", ai: i, bi: j, text: b[j] }); j++; }
  }
  const changed = ops.map((o, k) => (o.t === "eq" ? -1 : k)).filter((k) => k >= 0);
  if (changed.length === 0) return "";
  const out: string[] = [`--- a/${label}`, `+++ b/${label}`];
  let p = 0;
  while (p < changed.length) {
    let last = changed[p], q = p;
    while (q + 1 < changed.length && changed[q + 1] - last <= context * 2 + 1) { q++; last = changed[q]; }
    const lo = Math.max(0, changed[p] - context), hi = Math.min(ops.length - 1, last + context);
    let aStart = -1, aCount = 0, bStart = -1, bCount = 0;
    const body: string[] = [];
    for (let x = lo; x <= hi; x++) {
      const o = ops[x];
      if (o.t === "eq") { if (aStart < 0) aStart = o.ai + 1; if (bStart < 0) bStart = o.bi + 1; aCount++; bCount++; body.push(" " + o.text); }
      else if (o.t === "del") { if (aStart < 0) aStart = o.ai + 1; aCount++; body.push("-" + o.text); }
      else { if (bStart < 0) bStart = o.bi + 1; bCount++; body.push("+" + o.text); }
    }
    if (aCount === 0) aStart = ops[lo].ai;
    if (bCount === 0) bStart = ops[lo].bi;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...body);
    p = q + 1;
  }
  return out.join("\n");
}

// ---- 运行器 ----
// Verdict 是三路线统一的返回形状：接受时带 content+note（note 说明"为什么接受"），
// 拒绝时带 message+detail（detail 附行号位置）——接受与拒绝都有可解释的输出。
function printVerdict(editor: string, rid: string, v: Verdict): void {
  if (v.ok) console.log(`    [${editor}] ${rid} → ACCEPT: ${v.note}`);
  else {
    console.log(`    [${editor}] ${rid} → REJECT: ${v.message}`);
    if (v.detail) console.log(`        ↳ ${v.detail}`);
  }
}

// execR 固定次序：读当前文件 → 判定 → 打印 → 仅 ACCEPT 写盘并打 diff。REJECT 不触碰文件是
// 三路线共享的底线（chapter5.md L315/L323：失败时文件保持原样），沙盒内容只被接受的编辑改变。
function execR(editor: string, rid: string, target: string, rel: string, make: (before: string) => Verdict): void {
  const before = readFileSync(target, "utf-8");
  const v = make(before);
  printVerdict(editor, rid, v);
  if (v.ok) { writeFileSync(target, v.content); console.log(unifiedDiff(rel, before, v.content)); } // REJECT 不写盘
}

function showFile(rel: string, abs: string): void {
  const lines = readFileSync(abs, "utf-8").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  console.log(`  ── ${rel}（${lines.length} 行）──`);
  lines.forEach((l, i) => console.log(`  ${String(i + 1).padStart(2)} | ${l}`));
}

rmSync(SANDBOX, { recursive: true, force: true });
mkdirSync(SANDBOX, { recursive: true });
writeFileSync(CONF_PATH, SERVICES_CONF);
writeFileSync(CODE_PATH, CODE_JS);

let step = 0;
const banner = (s: string): void => { step++; console.log(`\n[${step}] ${s}`); };
const reqLine = (s: string): void => console.log(`    请求: ${s}`);

banner("准备沙盒（rm -rf sandbox/ 后重建；全部文件操作限制在 demo 目录的 sandbox/ 内）");
console.log("    sandbox/services.conf — 15 行，仿 chapter5.md L317：[download]/[upload] 各有 timeout = 30");
console.log("    sandbox/code.js       — 31 行，同一函数体片段在两个函数中各出现一次");

// R1 vs R2 是同一文件的最小对照：定位信息不足（裸 "timeout = 30"，两处匹配）→ 带行号拒绝、
// 文件保持原样（L317）；把小节标题并进 old_string 后唯一命中、精确落盘——多给一行上下文
// 就能消歧，这正是 unique 路线"失败可解释"的教学点。
banner("R1 · editor-unique · services.conf —— 只给 timeout = 30（chapter5.md L317 的两处匹配例子）");
reqLine('edits = [{ old: "timeout = 30", new: "timeout = 60" }]');
execR("editor-unique", "R1", CONF_PATH, REL_CONF, (b) => editorUnique(REL_CONF, b, [{ old: "timeout = 30", new: "timeout = 60" }]));
console.log("        ↳ 文件保持原样（chapter5.md L317：两处匹配时文件应保持原样）");

banner("R2 · editor-unique · services.conf —— 小节标题+设置行一起作为旧字符串（chapter5.md L317）");
reqLine('edits = [{ old: "[download]\\ntimeout = 30", new: "[download]\\ntimeout = 60" }]');
execR("editor-unique", "R2", CONF_PATH, REL_CONF, (b) => editorUnique(REL_CONF, b, [{ old: R2_OLD, new: R2_NEW }]));

// R3 vs R4 考行号路线的两半：重叠 → 整批拒绝、不做部分应用（部分应用会让"到底改了哪些"
// 变成猜谜）；不相交 → 全部基于同一初始快照倒序一次应用，第二个区间的行号不因第一个区间
// 先生效而漂移（README「观察什么」：R4 的 [6,8] 命中的是 uploadRetry，downloadRetry 里相同的
// 源码行 21-23 未被动过——行号路线只认行号，这正是 L321"行号属于哪个版本"的具体形状）。
banner("R3 · editor-lines · code.js —— 相邻重叠区间（chapter5.md L323：检查重叠区间并整体应用）");
reqLine('ranges = [{ start: 2, end: 4, replacement: "…R3 区间A…" }, { start: 4, end: 6, replacement: "…R3 区间B…" }]（两区间共享第 4 行）');
execR("editor-lines", "R3", CODE_PATH, REL_CODE, (b) =>
  editorLines(REL_CODE, b, [
    { start: 2, end: 4, replacement: "const MAX_DELAY = 8000;\n// R3: 区间 A（整体拒绝，不落盘）" },
    { start: 4, end: 6, replacement: "function uploadRetry() {\n  const MAX = 3; // R3: 区间 B" },
  ]));

banner("R4 · editor-lines · code.js —— 不相交区间 [2,3] 与 [6,8]（同一初始快照，倒序一次应用）");
reqLine('ranges = [{ start: 2, end: 3, replacement: "…" }, { start: 6, end: 8, replacement: "…" }]');
execR("editor-lines", "R4", CODE_PATH, REL_CODE, (b) =>
  editorLines(REL_CODE, b, [{ start: 2, end: 3, replacement: R4A }, { start: 6, end: 8, replacement: R4B }]));

// R5 vs R6 考锚点路线的消歧递进：片段锚点得到两组候选 → 逐组报起止行号（L331"把这些位置
// 告诉模型"）；给 head 加上函数名锚点后组合唯一才动手。锚点路线把"补上下文"还给模型的
// 下一轮请求，工具本身保持"不确定就不动手"。
banner("R5 · editor-anchor · code.js —— 片段在两个函数中各出现一次（chapter5.md L331：多候选报位置）");
reqLine(`{ head: "  const MAX = 3;", tail: "  return delay;", new: "…" }`);
execR("editor-anchor", "R5", CODE_PATH, REL_CODE, (b) => editorAnchor(REL_CODE, b, { head: "  const MAX = 3;", tail: R5_TAIL, new: "" }));

banner("R6 · editor-anchor · code.js —— 加函数名锚点后唯一（chapter5.md L331：相邻函数名等锚点帮助确定范围）");
reqLine(`{ head: "function downloadRetry() {\\n  const MAX = 3;", tail: "  return delay;", new: "…9 行…" }`);
execR("editor-anchor", "R6", CODE_PATH, REL_CODE, (b) => editorAnchor(REL_CODE, b, { head: R6_HEAD, tail: R5_TAIL, new: R6_NEW }));

banner("最终文件内容（各次 ACCEPT 已写回 sandbox/，REJECT 未触碰文件）");
showFile(REL_CONF, CONF_PATH);
showFile(REL_CODE, CODE_PATH);

// 对比表把三条路线按同一组维度并排：定位依据 / 参数量 / 歧义处理 / 书中建议顺序——字符数
// 是本次实跑的真实值；L333 的建议顺序（unique 默认首选、大段删除压缩参数量时再引入行号或
// 锚点）就是"参数量 vs 确定性"这条权衡线的结论。
banner("三条编辑路线对比（书中建议顺序：chapter5.md L333）");
console.log([
  "| 路线 | 定位依据 | 单次编辑参数量 | 歧义处理 | 书中建议顺序 |",
  "|---|---|---|---|---|",
  `| editor-unique | 唯一原文子串 | old ${R2_OLD.length} + new ${R2_NEW.length} = ${R2_OLD.length + R2_NEW.length} 字符（输出完整原文，L319） | 0/多处匹配→带位置拒绝；两两重叠→合并（L315，edit-diff.ts:296-316/384-393） | ① 默认首选：确定性、失败可解释、差异可复核（L333） |`,
  `| editor-lines | 同一初始快照的行号区间 | 行号 4 个整数 + 替换文本 ${R4A.length + R4B.length} 字符 | 区间重叠→整体拒绝、不做部分应用（L323） | ② 大段删除压缩参数量时引入（L333）；代价：行号绑定读取时的版本（L321） |`,
  `| editor-anchor | 首尾各几行锚点 | head ${R6_HEAD.length} + tail ${R5_TAIL.length} + new ${R6_NEW.length} = ${R6_HEAD.length + R5_TAIL.length + R6_NEW.length} 字符（2 行锚点定位 10 行区间） | head→tail 先后顺序检查；多组合→逐组列出起止行号（L331） | ② 大段删除压缩参数量时引入（L329/L333） |`,
].join("\n"));
console.log("\ndemo 完成");
