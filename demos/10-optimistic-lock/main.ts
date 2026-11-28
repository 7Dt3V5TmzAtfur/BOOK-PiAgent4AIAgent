// demo 10-optimistic-lock —— 乐观锁防丢更新与跨文件语义冲突检测
// 依据 ai-agent-book/book/chapter10.md L556-566：
//   L560 文件级冲突（后写覆盖前写）/ L562 语义冲突 / L564 乐观锁（版本检查+写入为一个原子操作）
//   L566 worktree/分支 + 合并点检查
// 纯 Node fs，无 LLM 调用。三个"成员"是确定性脚本函数。
// 一切文件操作限制在本 demo 的 sandbox/ 子目录内。
// 机制地图：[1] 夹具——三个共享文件各从 v7 起步（书 L564"把术语表的当前版本记为 7"），每个场景先重置回 v7；
//           [2] commitArtifact——书 L564 的乐观锁提交：提交时把版本检查与写入作为一个原子操作，旧提交被拒、重读合并；
//           [3] 三个"成员"——确定性编辑函数（甲加术语 / 乙改描述 / 重排者改图片编号）；
//           [4] 三个场景——无锁丢更新（L560）→ 乐观锁防丢更新（L564）→ 合并点跨文件语义冲突检查（L562 + L566）。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// sandbox/shared/ 是书 L148-175"虚拟文件系统"里"共享空间"一层的最小实现：三个成员都读写同一目录。
// 真实系统里这一层通常由版本控制系统承担（worktree/分支），demo 用裸文件把机制摊开在可见的几十行里。
const SANDBOX = join(import.meta.dirname, "sandbox");
const SHARED = join(SANDBOX, "shared");
const GLOSSARY = join(SHARED, "glossary.json");
const IMAGES = join(SHARED, "images.md");
const CHAPTER = join(SHARED, "chapter.md");

// ---------- 夹具（书 L564："把术语表的当前版本记为 7"） ----------
// 固定 v7 起点让场景1/2 成为严格对照：两者操作顺序完全相同，唯一变量是"乙的提交走不走乐观锁"。
type Term = { term: string; definition: string };
type Glossary = { version: number; terms: Term[] };

// 三个夹具是互相引用的产物：chapter.md 正文引用 images.md 的图片编号，编号表定义编号——
// 这条"图文对应"关系就是场景3 语义冲突的载体；术语表则承载场景1/2 的文件级冲突。
const GLOSSARY_V7: Glossary = {
  version: 7,
  terms: [
    { term: "Agent", definition: "能够感知环境、自主行动以达成目标的程序。" },
    { term: "Tool", definition: "Agent 可调用的外部函数或接口。" },
    { term: "Handoff", definition: "把任务从一个成员移交给另一个成员的过程。" },
  ],
};

// images.md 的编号表与 chapter.md 的正文引用互为对方的"事实来源"：改表不改正文（或反之）的空间就在这组夹具里。
const IMAGES_V7 = `<!-- version: 7 -->
# 图片编号定义表

| 编号 | 内容 | 所属章节 |
|---|---|---|
| img-11 | Agent 系统架构图 | 第三章 |
| img-12 | 多 Agent 协作拓扑图 | 第十章 |
| img-13 | 多 Agent 失败模式分类 | 第十章 |
`;

const CHAPTER_V7 = `<!-- version: 7 -->
# 第十章：多 Agent 协作的失败模式

多个成员共同执行任务后，故障可能出现在角色、交接和验证之间。
共享产物使成员能够接续工作，也带来了同时修改的问题，全书多 Agent 拓扑见图 img-12。
`;

// ---------- 版本随内容存放：glossary.json 用 version 字段，md 用首行 <!-- version: N --> ----------
// 版本号为什么随内容存放：它是"提交者读到的快照"的编号。读取方就地可见当前版本；
// 升号统一由提交点（commitArtifact）完成，提交者只声明自己基于哪个旧版本——新旧之争由提交点裁决，不靠成员自觉。
function formatGlossary(g: Glossary): string {
  const terms = g.terms.map((t) => `    ${JSON.stringify(t)}`).join(",\n");
  return `{\n  "version": ${g.version},\n  "terms": [\n${terms}\n  ]\n}\n`;
}

function parseVersion(raw: string, path: string): number {
  // 缺版本字段/版本头直接抛错：没有版本号的内容无法参与"提交时比对"的协议，宁可显式失败也不静默猜版本。
  if (path.endsWith(".json")) {
    const obj = JSON.parse(raw) as { version?: number };
    if (typeof obj.version !== "number") throw new Error(`缺少 version 字段: ${path}`);
    return obj.version;
  }
  const m = raw.match(/^<!--\s*version:\s*(\d+)\s*-->/);
  if (!m) throw new Error(`缺少版本头 <!-- version: N -->: ${path}`);
  return Number(m[1]);
}

// 提交内容统一改写为目标版本号（提交者只管写自己基于旧版本的内容）
// 若不统一升号，提交内容里残留的旧版本号（如场景1 里 version 被回退成 7）会污染下一次版本判定。
function applyVersion(path: string, newContent: string, version: number): string {
  if (path.endsWith(".json")) {
    const g = JSON.parse(newContent) as Glossary;
    g.version = version;
    return formatGlossary(g);
  }
  return newContent.replace(/^<!--\s*version:\s*\d+\s*-->/, `<!-- version: ${version} -->`);
}

// ---------- 核心 API：commitArtifact（书 L564 的乐观锁提交） ----------
// 乐观锁的三要素都在这一个函数里：读取时记录版本（调用方传入 baseVersion）、提交时先比对版本、
// 版本已变则拒绝旧提交。拒绝不是失败，而是合并提示（书 L564"程序就能发现需要合并"）——
// 调用方收到 { ok:false, currentVersion } 后重读、合并、以新 baseVersion 再提交（场景2 的四步日志）。
type CommitOk = { ok: true; newVersion: number };
type CommitRejected = { ok: false; currentVersion: number; baseVersion: number };
type CommitResult = CommitOk | CommitRejected;

// 临时文件名带 pid 与自增序号：同进程多次提交互不覆盖；demo 结束即用完即弃（rename 成功后临时名消失）。
let tmpSeq = 0;

function commitArtifact(path: string, newContent: string, baseVersion: number): CommitResult {
  const currentVersion = existsSync(path) ? parseVersion(readFileSync(path, "utf8"), path) : 0;
  if (baseVersion !== currentVersion) {
    console.log(`  ✗ 提交拒绝：当前版本 v${currentVersion}，你基于 v${baseVersion}`);
    return { ok: false, currentVersion, baseVersion };
  }
  // 版本检查与写入作为一个原子操作：先写同目录临时文件，再 rename 原子替换
  // temp+rename 保证观察者看到的要么是旧文件要么是新文件，不会读到写了一半的内容；
  // 边界：demo 顺序执行，"读版本→rename"两步之间不会被打断——真正多进程并发下 rename 只保证
  // "写入"原子，"检查+写入"整体原子还需要文件锁（flock）或单文件 CAS/账本，demo 未实现多进程互斥。
  const finalContent = applyVersion(path, newContent, currentVersion + 1);
  const tmp = `${path}.tmp-${process.pid}-${++tmpSeq}`;
  writeFileSync(tmp, finalContent);
  renameSync(tmp, path);
  return { ok: true, newVersion: currentVersion + 1 };
}

// ---------- diff（简单 LCS 行级 diff，用于场景1的前后对比） ----------
// 丢更新静默发生、无任何报错，只能靠前后 diff 取证：看被删的（-）是谁的行，就知道丢的是谁的更新。
type DiffLine = { tag: "-" | "+" | "="; line: string };

function diffLines(a: string[], b: string[]): DiffLine[] {
  // 经典 LCS 动态规划：最长公共子序列之外的行就是增删——教学 demo 自带 diff，读者无需安装任何工具。
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ tag: "=", line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ tag: "-", line: a[i] }); i++; }
    else { out.push({ tag: "+", line: b[j] }); j++; }
  }
  while (i < n) out.push({ tag: "-", line: a[i++] });
  while (j < m) out.push({ tag: "+", line: b[j++] });
  return out;
}

function printDiff(title: string, before: string, after: string): void {
  // 展示口径：未变行只显示前两行，让"谁丢了谁还在"集中在 - / + 行上，一眼看出丢的是谁的更新。
  console.log(`  --- ${title}（- 被删除 / + 新写入）`);
  const lines = diffLines(before.replace(/\n$/, "").split("\n"), after.replace(/\n$/, "").split("\n"));
  let run = 0;
  for (const { tag, line } of lines) {
    if (tag === "=") {
      run++;
      if (run <= 2) console.log(`      ${line}`);
      else if (run === 3) console.log("      ……（未变行省略）");
    } else {
      run = 0;
      console.log(`    ${tag} ${line}`);
    }
  }
}

// ---------- 三个"成员"：确定性脚本函数 ----------
// 成员只拿"读到的旧内容"做自己的修改、返回新内容；怎么提交（走不走乐观锁）由场景决定——
// 场景1 里乙绕过 commitArtifact，场景2 里乙走 commitArtifact，成员函数本身一字不改（对照的关键）。
// 甲：新增一条术语（书 L564 的"甲"）
function jiaEdits(raw: string): string {
  const g = JSON.parse(raw) as Glossary;
  g.terms.push({ term: "Worktree", definition: "为每个成员分配的独立工作目录，用于隔离同时发生的文件修改。" });
  return formatGlossary(g);
}

// 乙：修改已有术语 Tool 的描述（书 L564 的"乙"）
function yiEdits(raw: string): string {
  const g = JSON.parse(raw) as Glossary;
  const t = g.terms.find((t) => t.term === "Tool");
  if (t) t.definition = "Agent 可调用的外部函数或接口，需在配置中声明用途与边界。";
  return formatGlossary(g);
}

// 重排者：images.md 中 img-12 改名为 img-15（书 L562 的"Agent A 重编全书图片编号"），行内保留"原 img-12"出处
function renumberEdits(raw: string): string {
  return raw
    .replace("| img-12 |", "| img-15 |")
    .replace("多 Agent 协作拓扑图 |", "多 Agent 协作拓扑图（原 img-12） |");
}

// 乙改章节正文：新增一段总结，原有的 img-12 引用原样保留（书 L562 的"Agent B 同时修改章节并引用原编号"）
function yiChapterEdits(raw: string): string {
  return raw + "并发冲突可先区分文件级与语义冲突两个层次：前者是后写覆盖前写，后者发生在图文这类关联产物之间。\n";
}

// ---------- 合并点的跨文件检查器（书 L562 + L566"在合并点检查冲突"） ----------
// 为什么检查要后置到"合并点"而不是做进提交里：两个提交各自合法（都通过乐观锁、改的是不同文件），
// 文件级合并工具看不到任何文本冲突；但跨文件关联（chapter.md 的 img-* 引用 ↔ images.md 的编号表）已经失效。
// 这是书 L562 的语义冲突——只有"知道这两个文件有关联"的检查器能在合并点对照出来（书 L566：合并点检查冲突）。
// 边界：检查器只能查"已编码的关联"（img-* ↔ 编号表），未建模的关联（如正文措辞与图片内容不符）它查不出。
function checkCrossFile(chapterPath: string, imagesPath: string): string[] {
  // 版本头不参与关联检查：语义冲突比的是"内容之间的引用关系"，与版本号无关。
  const strip = (s: string) => s.replace(/^<!--\s*version:\s*\d+\s*-->\n?/, "");
  const chapter = strip(readFileSync(chapterPath, "utf8"));
  const images = strip(readFileSync(imagesPath, "utf8"));
  const refs = [...new Set(chapter.match(/img-\d+/g) ?? [])].sort();
  const defined = new Set<string>();
  const renamed = new Map<string, string>(); // 旧编号 -> 新编号（来自"原 img-XX"出处标记）
  // 两边各自取证：正文里引用了哪些编号、编号表里现在定义了哪些编号——交集之外就是悬空引用。
  // 重排者在表内保留"原 img-XX"出处标记，检查器据此把旧编号映射到新编号，区分"已改名"与"真悬空"。
  for (const row of images.split("\n")) {
    const id = row.match(/^\|\s*(img-\d+)\s*\|/);
    if (!id) continue;
    defined.add(id[1]);
    const old = row.match(/原 (img-\d+)/);
    if (old) renamed.set(old[1], id[1]);
  }
  const problems: string[] = [];
  for (const ref of refs) {
    if (defined.has(ref)) continue;
    // 悬空引用分两类：能映射到新编号的（已改名）与映射不到的（真删了）——提示语分别给出去向与现存编号。
    const now = renamed.get(ref);
    problems.push(
      now
        ? `语义冲突：chapter.md 引用 ${ref}，但 images.md 已无此编号（现为 ${now}）`
        : `语义冲突：chapter.md 引用 ${ref}，但 images.md 已无此编号（现有编号：${[...defined].sort().join("、")}）`,
    );
  }
  // 返回问题清单而不直接打印：检查器与展示分离——合并点的动作（报冲突、拦合并）由场景决定。
  return problems;
}

// ---------- 场景 ----------
// 每个场景先把夹具重置回 v7：场景互不污染，场景1/2 才能做成"同顺序、只差一步"的严格对照。
function reset(): void {
  rmSync(SHARED, { recursive: true, force: true });
  mkdirSync(SHARED, { recursive: true });
  writeFileSync(GLOSSARY, formatGlossary(GLOSSARY_V7));
  writeFileSync(IMAGES, IMAGES_V7);
  writeFileSync(CHAPTER, CHAPTER_V7);
}

function showVersions(): void {
  // 版本号就地可读：任何成员在提交前都能自查"我基于的快照是否已过期"，这是乐观锁"读取时记录版本"的那一半。
  const v = (p: string) => parseVersion(readFileSync(p, "utf8"), p);
  console.log(`  当前共享区：glossary.json v${v(GLOSSARY)} / images.md v${v(IMAGES)} / chapter.md v${v(CHAPTER)}`);
}

// 场景1：无锁丢更新（书 L560）——乙绕过版本检查整份写回
// 关键设定：甲、乙读到的都是 v7 同一快照，乙不知道甲提交过——丢更新就发生在"读"与"写"的间隔里。
function scene1(): void {
  console.log("\n[2] 场景1：无锁丢更新（chapter10.md:560）——乙不用版本检查，整份写回旧内容");
  reset();
  const jiaRaw = readFileSync(GLOSSARY, "utf8");
  const yiRaw = readFileSync(GLOSSARY, "utf8");
  console.log("  甲读到 v7；乙也读到 v7（此刻甲尚未提交，双方基于同一旧版本）");
  // 甲走 commitArtifact：版本检查通过、升 v8——一切合规。
  const r1 = commitArtifact(GLOSSARY, jiaEdits(jiaRaw), 7);
  console.log(`  甲：新增术语 Worktree，走 commitArtifact 提交成功 → v${r1.ok ? r1.newVersion : "?"}`);
  const afterJia = readFileSync(GLOSSARY, "utf8");
  console.log("  乙：不知道版本已变，把自己的旧内容 + 修改直接 writeFileSync 整份写回（未走 commitArtifact）");
  // 反面路径的核心：乙基于"读到的旧快照"整份写回——快照里没有甲的 Worktree，写回即抹掉它；
  // 乙甚至不知道自己干了什么（没有任何报错、也没有任何拒绝）。这就是"绕过提交点"的代价。
  writeFileSync(GLOSSARY, yiEdits(yiRaw));
  const afterYi = readFileSync(GLOSSARY, "utf8");
  printDiff("甲提交后 v8 → 乙覆盖后", afterJia, afterYi);
  // diff 取证要点：被删（-）的是甲的行（Worktree 条目），乙自己的修改保留——丢的是**别人**的更新；
  // version 字段被整份写回时一起回退（8→7），是"旧提交覆盖新状态"的物证，也埋下后续版本判定的隐患。
  console.log("  ✱ 文件级冲突：后写覆盖前写 —— 甲新增的 Worktree 条目消失，全程无任何报错；");
  console.log("    连文件内的 version 字段都被乙一起回退（8 → 7），是旧提交整份写回的物证");
}

// 场景2：乐观锁（书 L564）——同样的操作顺序，提交一律走 commitArtifact
// 药效验证：场景1 的丢更新事故，在唯一变量（乙的提交方式）修正后不再发生。
function scene2(): void {
  console.log("\n[3] 场景2：乐观锁（chapter10.md:564）——同样顺序，乙的提交带 baseVersion 检查");
  reset();
  const jiaRaw = readFileSync(GLOSSARY, "utf8");
  const yiRaw = readFileSync(GLOSSARY, "utf8");
  console.log("  甲读到 v7；乙也读到 v7");
  const r1 = commitArtifact(GLOSSARY, jiaEdits(jiaRaw), 7);
  console.log(`  甲：提交成功 → v${r1.ok ? r1.newVersion : "?"}（新增 Worktree）`);
  console.log("  乙：以 baseVersion=7 提交自己的修改 ——");
  // 与场景1的同一时刻、同一顺序，唯一差别：乙的提交带 baseVersion 走 commitArtifact。
  const r2 = commitArtifact(GLOSSARY, yiEdits(yiRaw), 7);
  if (!r2.ok) {
    console.log("  → 四步日志：拒绝 → 重读 → 合并 → 提交成功");
    // "拒绝 → 重读 → 合并 → 提交"四步把丢失更新变成显式合并动作：乙重读 v8（已含甲的 Worktree），
    // 在甲的修改之上叠加自己的修改，再以新 baseVersion 提交——两种修改都活到终态。
    const latest = readFileSync(GLOSSARY, "utf8"); // 重读 v8，里面已有甲的 Worktree
    console.log(`  乙：重读到 v${parseVersion(latest, GLOSSARY)}，把甲的修改保留、叠加自己对 Tool 的修改`);
    // "合并"在 demo 里就是"基于重读到的最新内容重新套用自己的修改"——乙的编辑函数吃最新内容，天然保住甲的行。
    const r3 = commitArtifact(GLOSSARY, yiEdits(latest), r2.currentVersion);
    console.log(`  乙：以 baseVersion=${r2.currentVersion} 再次提交 → ${r3.ok ? `成功 v${r3.newVersion}` : "再次被拒（异常）"}`);
  }
  const final = JSON.parse(readFileSync(GLOSSARY, "utf8")) as Glossary;
  // 终态校验两条都查：甲的 Worktree 还在、乙的 Tool 修改也在——乐观锁的收益就是"谁的更新都不丢"。
  const jiaAlive = final.terms.some((t) => t.term === "Worktree");
  const yiAlive = final.terms.some((t) => t.term === "Tool" && t.definition.includes("边界"));
  console.log(`  终态 v${final.version}：甲的 Worktree ${jiaAlive ? "在 ✓" : "丢了 ✗"}；乙对 Tool 的修改 ${yiAlive ? "在 ✓" : "丢了 ✗"}`);
  console.log("  对比场景1：同样的操作顺序，多了\"提交前检查版本\"一步，丢更新就变成了显式的合并");
}

// 场景3：语义冲突（书 L562）——不同文件、无文本冲突，图文对应失效
function scene3(): void {
  console.log("\n[4] 场景3：语义冲突（chapter10.md:562）——改的是不同文件，合并点做跨文件检查（chapter10.md:566）");
  console.log("  （模拟书 L566 的建议：各成员在独立 worktree/分支修改，在合并点检查冲突）");
  // demo 用"两个提交都成功 + 合并点事后检查"模拟 worktree 工作法：并行修改期间互不可见，冲突推迟到合并点暴露。
  reset();
  const imRaw = readFileSync(IMAGES, "utf8");
  const chRaw = readFileSync(CHAPTER, "utf8");
  // 注意两个提交都合规（版本检查通过、各自文件）——后面的冲突不是"谁绕过了锁"，而是"锁根本管不到跨文件关联"。
  const r1 = commitArtifact(IMAGES, renumberEdits(imRaw), 7);
  console.log(`  重排者：images.md 的 img-12 改名为 img-15，提交成功 → v${r1.ok ? r1.newVersion : "?"}`);
  const r2 = commitArtifact(CHAPTER, yiChapterEdits(chRaw), 7);
  console.log(`  乙：chapter.md 新增一段总结（仍引用 img-12），提交成功 → v${r2.ok ? r2.newVersion : "?"}`);
  console.log("  合并点：两个文件互不重叠、无文本冲突（git 这类文本合并工具不会报冲突），运行跨文件检查器 ——");
  // 两个提交都成功、文本层干净，但"图文对应"已失效：chapter.md 仍引用 img-12，images.md 已只剩 img-15。
  // 这类冲突在文件级工具的盲区里，只能由知道跨文件关联的检查器在合并点兜住（书 L562/L566）。
  const problems = checkCrossFile(CHAPTER, IMAGES);
  // 有问题不回滚提交——合并点检查的产出是"人要知道的冲突报告"，不是自动撤销（谁对谁错要交给裁决）。
  if (problems.length === 0) console.log("  ✓ 未发现语义冲突");
  else for (const p of problems) console.log(`  ✱ ${p}`);
}

function main(): void {
  // 三个场景层层递进：先看病（无锁丢更新）、再开药（乐观锁）、最后补一类药管不到的病（语义冲突）。
  console.log("demo 10-optimistic-lock —— 乐观锁防丢更新与跨文件语义冲突检测（chapter10.md L556-566）");
  mkdirSync(SANDBOX, { recursive: true });
  console.log("\n[1] 初始化共享区 sandbox/shared/：glossary.json / images.md / chapter.md");
  // 共享区即"多 Agent 共享文件系统"的最小舞台：三个文件、三个版本号，后面三个场景都在这同一块地上演。
  reset();
  showVersions();
  scene1();
  scene2();
  scene3();
  console.log("\n[5] 小结：场景1 后写覆盖前写，甲的更新静默丢失；场景2 拒绝→重读→合并→提交成功，两种修改都保留；");
  console.log("    场景3 两个提交都成功（无文本冲突），但检查器在合并点报出 img-12 悬空引用——语义冲突要靠跨文件检查。");
  console.log("demo 完成");
}

main();
