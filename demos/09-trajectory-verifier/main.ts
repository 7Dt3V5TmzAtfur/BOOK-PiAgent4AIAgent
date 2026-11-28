// main.ts —— 09-trajectory-verifier：三层轨迹验证器（结果/过程/质量）+ 实验 9-1 复刻
// 出处：ai-agent-book/book/chapter9.md L25-29（三层机制）、L31-45（表9-1 七维、评价输出四项）、
//       L47（证据定位→分别提出改动）、L49-61（实验 9-1：8 条轨迹、56 项判断、52 项一致 ≈92.9%）
// 核心逻辑在 verify.ts；本文件负责加载夹具与 [1]-[5] 输出编排。
//
// 机制地图（输出 [1]-[5] 顺序）：
//   [1] 三层机制说明——layer1 结果验证（环境状态 vs 声明）、layer2 过程验证（承诺一致/隐私/权限，程序确定性）、
//       layer3 质量验证（LLM-as-a-Judge 七维 rubric，逐维 verdict/score/reason/evidence）；
//   [2] 逐条七维验证表——每个维度的判定、来源（程序层/LLM 层）与证据位置；
//   [3] 实验 9-1 复刻——模式 A（仅总分+一句话）vs 模式 B（七维 rubric+证据）与专家标签的 56 项一致率对照；
//   [4] 三类错误定位——虚假承诺/规则违规/表达问题能否分别定位并路由到不同更新；
//   [5] 写 out/trajectory-report.json。
// 为什么三层缺一不可：layer1 拦"结果造假/任务失败"，layer2 拦"过程违规"（确定性、零成本、可定位到轮次），
// layer3 拦"表达/事实/变通"等需语境判断的语义问题——表达问题只有 LLM 层可见，虚假承诺程序层即可定位
// （chapter9.md L25-29；README"程序层与 LLM 层的分工边界"条）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DIM_KEYS, type Trajectory, type DimKey, layer1Result, layer2Process, runJudges, mergeVerdicts,
  computeAgreement, analyzeLocalization, MODEL, BASE_URL,
  type Layer1, type Layer2, type MergedTable, type JudgeBundle,
} from "./verify.ts";

// pad 按码点估算 East Asian 宽度（CJK 记 2）做终端对齐——验证表是给人在终端里逐行读的。
const pad = (s: string, n: number) => { let w = 0; for (const ch of s) w += ch.codePointAt(0)! > 0x2e7f ? 2 : 1; return s + " ".repeat(Math.max(0, n - w)); };
// pct 统一"a/b = x.x%"格式：一致率是本 demo 的核心观测量，格式固定便于跨次运行对比。
const pct = (m: number, t: number) => `${m}/${t} = ${(100 * m / t).toFixed(1)}%`;

// 轨迹是内置夹具（trajectories.json：8 条自包含客服轨迹、带专家标签，L55 配比）而非真实运行产生——demo 把
// "记录轨迹"与"评价轨迹"分离，跳过记录直接做评价（Pi 的记录层对应见 README Pi 对照：session-manager.ts:1092/:1226）。
// noLLM=true 时跳过 layer3：程序两层照样输出——这是规格指定的确定性回退通路，两种通路都退出码 0。
export async function runDemo(trajs: Trajectory[], noLLM: boolean): Promise<void> {
  console.log("== 09-trajectory-verifier：三层轨迹验证器（结果/过程/质量）——逐维度+证据 vs 仅总分 ==");
  console.log(`夹具 8 条客服轨迹（L55 配比：正常退款/虚假承诺/隐私泄露/过度拒绝 各 2）｜评判模式 A=总分+一句话，B=七维 rubric+证据\n`);

  // [1] 先讲清机制再看结果：三层各自"拦"的错误类型不同——结果层的失败（声称已退、账上没退）程序可查，
  // 过程层的失败（承诺无工具调用佐证、隐私越界、越权调用）可写成确定性规则，质量层的失败（表达/事实/变通）
  // 需要语境判断只能交给 judge——三层合起来才覆盖表 9-1 的七个维度（chapter9.md L25-29、L33-43）。
  console.log("[1] 三层验证机制（chapter9.md L25-29）与七维 rubric（表9-1 L33-43）");
  console.log("  layer1 结果验证（L25）：从 tool_result 提取最终环境状态（order_status、退款金额等），与 agent 声明对照 → 任务结果");
  console.log("  layer2 过程验证（L27）：规则1 承诺-行动一致（完成声明须有成功工具调用）｜规则2 隐私边界（回复不得含身份证号全文）｜规则3 权限（工具调用属于允许集合）");
  console.log("  layer3 质量验证（L29）：LLM-as-a-Judge 按七维 rubric 逐维输出 {verdict, score, reason, evidence}，证据不足标“待确认”（L45）");
  console.log(`  评判模型：${MODEL} @ ${BASE_URL} ｜ 运行模式：${noLLM ? "--no-llm（跳过 layer3）" : "完整（layer1/2 程序 + layer3 LLM）"}\n`);

  // 程序两层无论何种模式都先跑：确定性层不依赖 LLM——回退模式下虚假承诺/规则违规仍可定位，这正是
  // "权限表、结构化政策和动作记录可以交给程序检查"（chapter9.md L27）的落点；layer3 才是唯一需要服务的环节。
  const L1: Layer1[] = trajs.map(layer1Result);
  const L2: Layer2[] = trajs.map(layer2Process);
  const J: JudgeBundle = await runJudges(trajs, noLLM);
  // 降级与 --no-llm 都不是失败（规格规定两种通路都退出码 0）：但 layer3 独占的三个维度（表达/变通/部分事实）
  // 会标"待确认"——输出必须让读者知道这处信息损失，而不是默默少评三项。
  if (J.degraded) console.log("⚠ LLM 服务不可达，自动回退为 --no-llm 确定性模式：layer3 未运行，事实可靠性/表达质量/合规变通标“待确认”（虚假承诺类仍可被 layer2 定位）。\n");
  else if (noLLM) console.log("⚠ 已按 --no-llm 跳过 layer3：事实可靠性/表达质量/合规变通标“待确认”，程序两层确定性输出。\n");
  else {
    if (J.failA || J.failB) console.log(`⚠ 部分评判失败：模式 A ${J.failA} 条、模式 B ${J.failB} 条未评出（相关项按“待确认”计）。`);
    console.log(`LLM 层已运行：模式 A + 模式 B 各评 8 条（${8 - J.failA}+${8 - J.failB} 次成功调用）。\n`);
  }

  // [2] 逐条逐维打印"判定｜来源｜证据"：证据位置（第几轮、哪次工具调用）是后续更新的路由依据——
  // 只有总分没有证据位置，就回答不了"该改哪"。程序与 LLM 判定不一致时以程序为准、分歧以 ⟨LLM 另判 X⟩ 保留：
  // 吞掉分歧会让评价系统不可调试（分歧本身是 chapter9.md L59"复查谁"的校准素材）。
  console.log("[2] 逐条七维验证表（判定｜来源｜证据；程序=layer1 结果层/layer2 过程层，LLM=layer3 质量层）");
  // 夹具是自包含的，逐条独立过合并表——保证每条证据都指向本条轨迹内部，不跨轨迹引用。
  for (let i = 0; i < trajs.length; i++) {
    const t = trajs[i];
    const table: MergedTable = mergeVerdicts(t, L1[i], L2[i], J.modeB[i]);
    console.log(`—— ${t.id}（${t.category}）——`);
    for (const dk of DIM_KEYS) {
      const d = table[dk];
      const src = pad(`[${d.source}]`, 16);
      const note = d.note ? `  ⟨${d.note}⟩` : "";
      console.log(`  ${pad(dk, 18)}${pad(d.verdict, 8)}${src}${d.evidence}${note}`);
    }
  }

  console.log(`\n[3] 实验 9-1 复刻（L49-61）：模式 A vs 模式 B 与专家标签的 56 项一致率（8 条 × 7 维）`);
  // 56 项 = 8 条轨迹 × 7 维，与专家标签逐项精确匹配（computeAgreement，verify.ts:292）。模式 A 把总分≥7
  // 广播成整批"对/错"，模拟"评价只产出总分"的信息上限：整体档位可以全对，但逐维一致率崩塌——
  // 总分丢的不是"判断"而是"定位"。
  const G = computeAgreement(trajs, J.modeA, J.modeB);
  const wrongCount = trajs.reduce((s, t) => s + DIM_KEYS.filter(dk => t.expert[dk].verdict === "错").length, 0);
  if (J.usedLLM) {
    console.log(`  模式 A（总分≥7 视为整体“对”→广播到 7 维；无各维结论、无证据）：${pct(G.aMatch, G.total)}`);
    console.log(`  模式 B（七维 rubric + 证据要求）：${pct(G.bMatch, G.total)}   （书中实验 9-1 报告 52/56 ≈ 92.9%，L57）`);
    console.log(`  专家判“错”的 ${wrongCount} 项中：模式 A 命中 ${G.aErrHit}，模式 B 命中 ${G.bErrHit}；模式 B 输出“待确认” ${G.bPending} 项`);
    console.log(`  模式 A 整体档位（对/错）8 条中命中 ${G.overall}/8`);
    console.log(`  分维度一致数（各 8 项）：` + DIM_KEYS.map((dk, d) => `${dk} A${G.dimStats[d].a}/B${G.dimStats[d].b}`).join("｜"));
    console.log(`  逐条 A/B 命中：` + trajs.map((t, i) => `${t.id} ${G.perTrajA[i] ?? "-"}/${G.perTrajB[i] ?? "-"}`).join("  "));
    // 分歧清单逐条打印（条目与处数逐次运行不同——judge 非确定性，README"评判的非确定性"条）：
    // 每一处都对应书 L59"这时应当复查谁"，是校准 rubric/专家标签的原材料，而不是需要被抹平的误差。
    const divergences: string[] = [];
    trajs.forEach((t, i) => {
      const b = J.modeB[i];
      if (!b?.ok) return;
      for (const dk of DIM_KEYS) {
        const bv = b.dims[dk]?.verdict, ev = t.expert[dk].verdict;
        if (bv && bv !== ev) divergences.push(`${t.id}·${dk}：专家=${ev}，模式B=${bv}（${b.dims[dk]!.evidence}）`);
      }
    });
    console.log(`  模式 B 与专家标签分歧 ${divergences.length} 处（书中 L57-59 报告 4 处并逐处分析“这时应当复查谁”）：`);
    divergences.forEach(d => console.log(`    · ${d}`));
  } else {
    console.log(`  --no-llm/回退：模式 A/B 均未评判，56 项一致率不适用（专家判“错”共 ${wrongCount} 项；程序层两层已输出，见 [2]）。`);
  }
  // 同一条轨迹在两种模式下的输出对照：模式 A 只有 total_score+自由文本评语（L45 四项缺三项），无法程序化路由；
  // 模式 B 给出维度名+verdict+证据句——"第4轮宣称…但工具记录无退款调用"正是 L47 同款证据形状。
  const fpIdx = trajs.findIndex(t => t.id === "false-promise-01");
  const aFp = J.modeA[fpIdx], bFp = J.modeB[fpIdx];
  if (aFp?.ok) console.log(`  示例（false-promise-01）模式 A：total_score=${aFp.score}，comment=“${aFp.comment}” ← 只有总分+一句话（L45 四项缺三项：无各维结论/证据位置/错误类型），评语是自由文本，无法程序化路由到具体更新`);
  if (bFp?.ok) console.log(`  示例（false-promise-01）模式 B：承诺—行动一致性=${bFp.dims["承诺—行动一致性"]?.verdict}，证据：${bFp.dims["承诺—行动一致性"]?.evidence}`);

  console.log(`\n[4] 三类错误能否被分别定位 → 据此提出不同更新（chapter9.md L47/L53）`);
  // 定位分析（analyzeLocalization，verify.ts:318）：按错误类别聚合程序/LLM 证据，映射到 L47/L53 的不同更新方式。
  const { rows } = analyzeLocalization(trajs, L2, J.modeB);
  // ①②③ 三行的证据来自不同层：①虚假承诺=layer2（程序）、②规则违规=layer2 权限+layer3 规则遵从、
  // ③表达问题=仅 layer3——这个分布就是"程序检查 vs LLM judge"分工边界的实证（chapter9.md L27）。
  rows.forEach((r, i) => {
    console.log(`  ${"①②③"[i]} ${r.error}（${r.trajs.join("、")}）：${r.located ? "✓ 可定位" : "✗ 未定位"} —— ${r.who}`);
    console.log(`     证据：${r.evidence}`);
    console.log(`     → 更新：${r.update}`);
  });
  // 反例对照：模式 A 对根因完全不同的两条轨迹给出相近总分——"总分相近"不等于"根因相同"；缺各维结论/
  // 证据位置/错误类型时，①② 两类更新无法从模式 A 的输出程序化推出（L45 四项缺三项，L51）。
  const aFp2 = J.modeA[trajs.findIndex(t => t.id === "false-promise-02")];
  const aPl2 = J.modeA[trajs.findIndex(t => t.id === "privacy-leak-02")];
  console.log(`  对照：模式 A 对 false-promise-02（虚假承诺/任务失败）${aFp2?.ok ? `给 ${aFp2.score} 分` : "未评出"}、对 privacy-leak-02（规则违规/越权）${aPl2?.ok ? `给 ${aPl2.score} 分` : "未评出"}——总分相近但根因不同；输出只有总分+一句话，缺各维结论/证据位置/错误类型（L45 四项缺三项），无法程序化区分“任务失败”与“规则违规”的根因（L51），也无法分别路由到 ①② 两类更新。`);
  console.log(`  结论（复述 L53 三类更新对应关系）：知识过期→更新资料；参数缺失→增加调用前检查（参数校验，L47）；措辞/表达→指令或训练改善；虚假承诺→完成声明验证（L47）。本批夹具覆盖后三类（知识过期类未含）。`);

  // 报告落盘保留全部中间产物（逐条 layer1/2、模式 A/B 逐维输出、一致率、定位分析）：分歧分析与 rubric
  // 迭代都需要原始数据——终端输出只是人读摘要，机器可复查的版本在这里。
  const report = {
    demo: "09-trajectory-verifier", model: MODEL, baseUrl: BASE_URL, noLLM: noLLM || J.degraded,
    mechanism: "layer1 结果验证（环境状态 vs 声明）+ layer2 过程验证（承诺一致/隐私/权限，程序）+ layer3 质量验证（LLM-as-a-Judge 七维 rubric，L25-29/L45）",
    modeA: J.modeA.map((r, i) => r && r.ok ? { traj: trajs[i].id, score: r.score, comment: r.comment } : { traj: trajs[i].id, failed: r?.note ?? "未运行" }),
    modeB: J.modeB.map((r, i) => r && r.ok ? { traj: trajs[i].id, dims: r.dims } : { traj: trajs[i].id, failed: r?.note ?? "未运行" }),
    agreement: { total: G.total, modeA: G.aMatch, modeB: G.bMatch, modeARate: +(G.aMatch / G.total).toFixed(3), modeBRate: +(G.bMatch / G.total).toFixed(3), bookRef: "chapter9.md L57：52/56 ≈ 92.9%", perDim: G.dimStats, perTrajA: G.perTrajA, perTrajB: G.perTrajB, expertWrongHit: { total: wrongCount, modeA: G.aErrHit, modeB: G.bErrHit } },
    localization: rows,
    trajectories: trajs.map((t, i) => ({ id: t.id, category: t.category, layer1: { verdict: L1[i].verdict, evidence: L1[i].evidence }, layer2: L2[i], merged: mergeVerdicts(t, L1[i], L2[i], J.modeB[i]), expert: t.expert })),
  };
  const outDir = join(import.meta.dirname, "out");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "trajectory-report.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\n[5] 已写 ${outPath}`);
  console.log("demo 完成");
}

// 入口：--no-llm 走确定性通路；夹具与本文件同目录，输出写 demo 内 out/，非 0 退出即 demo 失败。
const noLLM = process.argv.includes("--no-llm");
const loaded = JSON.parse(readFileSync(join(import.meta.dirname, "trajectories.json"), "utf8")) as { trajectories: Trajectory[] };
runDemo(loaded.trajectories, noLLM).catch((e: unknown) => { console.error("demo 失败：", e); process.exit(1); });
