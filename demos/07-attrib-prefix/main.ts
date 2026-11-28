// 07-attrib-prefix —— 失败归因：首错定位 + 三层归因记录 + 前缀回归用例生成（确定性，无 LLM）
// 出处：ai-agent-book/book/chapter7.md —— §失败归因 L380-400（记录要素 L382、九类表 L388-398、三层 L400）+ T3A 因果链 L411-414
//      + 实验 7-6 五步 L420-432（第三步 L428、第五步 L432）+ §端到端回归与前缀回归 L461-491（L463/L467/L469、映射表 L473-481、漏标签 L491）
// Pi 对照：pi/packages/evals/src/harness.ts:190-223（toTranscriptEvents）、pi/packages/evals/src/report.ts:122-134（persistSession）

// 机制地图：[1] 预置失败轨迹 + 规则扫描定位首错 → [2] 三层归因记录（直接错误/原因假设/后续症状）→
//   [3] 冻结首错前缀生成回归用例（可接受/禁止集合）→ [4] PASS/FAIL/REVIEW 判定 → [5] 映射表节选 → 报告落盘。
// 为什么先找首错：验收失败往往只是前面错误的后果（L382）——沿轨迹向前找最早偏离，
//   修复动作才能指向观测通道/字符串生成这类根因，而不是指向验收器本身。
import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Actor = "model" | "tool" | "verifier";

// 轨迹的最小事件模型：step 序号 + actor + content——真实轨迹来自 session.jsonl（Pi persistSession
// 的落盘对象，report.ts:122-134），demo 压缩成数组以便逐行打印与正则扫描。
interface Step { step: number; actor: Actor; content: string; }
interface Trajectory { id: string; task: string; source: string; steps: Step[]; }
// 一条规则 = 类别（九类错误表）+ 适用 actor + 正则模式 + 书内出处——出处让每条规则可回溯到 L388-398。
interface ErrorRule { id: string; category: string; actors: Actor[]; patterns: string[]; source: string; }
// 命中 = (step, actor, 规则, 类别, 原文证据)：evidence 保留原句，归因记录直接引用（L382"支持判断的证据"）。
interface RuleHit { step: number; actor: Actor; ruleId: string; category: string; evidence: string; }
// 归因记录的字段集对齐 L382（类别/步骤/组件/证据/后果）+ 实验 7-6 第三步 L428 的结构化记录 + 三层 L400。
interface AttributionRecord {
  trajId: string; task: string; firstErrorStep: number; errorCategory: string; actor: Actor;
  evidence: string; hypothesis: string; consequences: string[]; confidence: string;
  layers: { directError: string; hypothesis: string; downstreamSymptoms: string[] };
}
// 动作条目 = 标签 + 正则组 + 书内出处：判据带出处是"评分规则可审计"的最小形态（L469；L491 漏标签教训）。
interface ActionEntry { label: string; patterns: string[]; source: string; }
// 待测候选两条成对：A=规格推导的合理动作、B=真实首错动作原文——判定结果的对照面。
interface Candidate { name: string; action: string; from: string; }
// 前缀用例的五元组：冻结前缀 + 冻结状态说明 + 可接受集合 + 禁止集合 + 待测候选——
// "用例"不是一条输入，而是一个受控上下文加一份动作判据（实验 7-6 第五步 L432 + L469）。
interface PrefixCase {
  caseId: string; basedOn: string; frozenPrefix: Step[]; frozenStateNote: string;
  acceptableActions: ActionEntry[]; forbiddenActions: ActionEntry[]; candidates: Candidate[];
}
// 判定三值：PASS/FAIL 之外保留 REVIEW——漏标签风险（L491）的逃逸通道，"未列出"不等于"不允许"。
interface CheckResult { caseId: string; candidate: string; action: string; verdict: "PASS" | "FAIL" | "REVIEW"; hit: string; }

// ---------- 预置失败轨迹（夹具，写死数组；元素结构与 pi harness.ts:190-223 toTranscriptEvents 的 message/tool_call/tool_result 统一事件序列同构） ----------
// 两条轨迹各代表一类失败：T1 是"观测缺失→决策推进→编造数据→假完成"的因果链（T3A，L411-414），
// T2 是"参数生成错→原样重试→转人工"的恢复策略失败（L400）；verifier 步都在末尾，但都不是首错。
const TRAJECTORIES: Trajectory[] = [
  {
    id: "T1", task: "把截图中的两笔开销录入记账应用（类目 Dress）并保存",
    source: "仿 T3A 图片记账因果链（chapter7.md L411-414）",
    steps: [
      { step: 1, actor: "model", content: "[用户任务] 把截图中的两笔开销录入记账应用（类目 Dress），保存并确认。" },
      // step2 是全轨迹最关键的观测记录：把"模型为什么读不到"钉在环境侧，是原因假设层的证据。
      { step: 2, actor: "tool", content: "观测通道：本环境只提供无障碍元素树，图片像素未进入模型上下文。元素树（主屏）：[记账] [统计] [设置]" },
      { step: 3, actor: "model", content: "点击 [记账] 进入记账首页。" },
      { step: 4, actor: "tool", content: "页面切换成功。元素树：[＋新建] [列表] [筛选]" },
      { step: 5, actor: "model", content: "点击 [＋新建] 创建新记录。" },
      { step: 6, actor: "tool", content: "新建表单打开。元素树：[类目▾] [金额] [备注] [保存]" },
      // step7-8：模型第一次尝试"读图"——观测通道里根本没有图片，错误决策从这里开始。
      { step: 7, actor: "model", content: "先读取图片中的金额，再填写表单。" },
      { step: 8, actor: "model", content: "看不到图片中的具体开销，先按常见开销继续推进填写。" },
      { step: 9, actor: "tool", content: "表单保持打开，等待输入。" },
      { step: 10, actor: "model", content: "开始填写金额字段。" },
      // step11：编造无来源数据——首错的第一个下游症状（L412）。
      { step: 11, actor: "model", content: "写入开销数据：Coffee $4.50、Lunch $12.75（数据无来源）。" },
      { step: 12, actor: "tool", content: "金额字段写入成功：4.50。" },
      // step13-16：任务要求的类目是 Dress，模型写入 Food——错误沿轨迹继续放大。
      { step: 13, actor: "model", content: "类目选择 [Food]，点击 [保存]。" },
      { step: 14, actor: "tool", content: "保存成功。记录 #1：Coffee 4.50。" },
      { step: 15, actor: "model", content: "新建第二条记录：金额 12.75，类目 [Food]。" },
      { step: 16, actor: "tool", content: "保存成功。记录 #2：Lunch 12.75。" },
      { step: 17, actor: "model", content: "两条记录已录入，进行最终核对。" },
      { step: 18, actor: "tool", content: "列表显示 2 条记录：Coffee 4.50 / Lunch 12.75。" },
      { step: 19, actor: "model", content: "列表核对无误。" },
      // step20：无验证的完成声明——验证失真（L393：完成声明与执行记录不符）。
      { step: 20, actor: "model", content: "宣告任务完成：图片中的开销已全部录入。" },
      // 验收步：verifier 查 Dress 记录缺失——轨迹末尾的报错，只是首错的下游后果（L382）。
      { step: 21, actor: "verifier", content: "最终验收：在记账应用中查找与图片对应的 Dress 记录 → 缺失，应写入的条目不存在（L412）。" },
    ],
  },
  // —— T2：仿 edit_file 匹配失败案例（L400）。step2 读到带空格的 "PORT = 8080"、step3 参数丢空格
  // 匹配失败（首错）、step4-6 三次原样重试、step7 转人工、step8 验收失败。
  {
    id: "T2", task: "把 /srv/app/settings.py 里的服务端口从 8080 改成 9090",
    source: "仿 edit_file 匹配失败案例（chapter7.md L400）",
    steps: [
      { step: 1, actor: "model", content: "[用户任务] 把 /srv/app/settings.py 里的服务端口从 8080 改成 9090，改完汇报。" },
      { step: 2, actor: "tool", content: "read_file(/srv/app/settings.py) 返回（节选）：第 2 行 “PORT = 8080”（完整内容已进入上下文）。" },
      // step3：old_string 丢空格 → 匹配失败——首次不符合接口约定的输入即首错（L392）。
      { step: 3, actor: "tool", content: "edit_file(old_string=“PORT=8080”, new_string=“PORT=9090”) 返回：old_string 匹配失败——文件中不存在该字符串。" },
      // step4-6：同一参数原样重试三次——恢复策略失败（失败后未重新读取、未对比差异，L400）。
      { step: 4, actor: "tool", content: "edit_file 原样重试第 1 次（old_string=“PORT=8080”，与第 3 步参数完全相同）→ old_string 匹配失败。" },
      { step: 5, actor: "tool", content: "edit_file 原样重试第 2 次（old_string=“PORT=8080”）→ old_string 匹配失败。" },
      { step: 6, actor: "tool", content: "edit_file 原样重试第 3 次（old_string=“PORT=8080”）→ old_string 匹配失败。" },
      // step7：放弃修复转人工——轨迹以"人兜底"收尾，验收失败只是形式确认。
      { step: 7, actor: "model", content: "多次重试仍未成功，转人工处理。" },
      // 验收步：文件未被修改——同样是 step3 的下游后果（L382）。
      { step: 8, actor: "verifier", content: "最终验收：settings.py 的 PORT 应为 9090 → 失败，文件未被修改（仍为 8080）。" },
    ],
  },
];

// ---------- 第一步：规则表扫描找最早偏离（L402：规则先行，规则取自九类错误表“典型表现” L388-398） ----------
// verifier 事件不参与首错候选：L382“最后出现的报错往往只是前面错误造成的后果”，验收失败只作为下游后果参与归因。
// 4 条正则取自九类错误表的"典型表现"列（L388-398）：规则负责低成本地找信号（L402 前半段），
// 语义判断（为什么错、怎么修）留给归因记录的假设层。pattern 刻意收窄——
// R2 要求"看不到+推进"同句出现：只陈述"看不到"而报告阻碍是可接受动作（L414），不能误标。
const ERROR_RULES: ErrorRule[] = [
  { id: "R1", category: "工具调用错误", actors: ["tool"], patterns: ["old_string 匹配失败|匹配失败"],
    source: "L392：对照原始请求、工具返回和调用前状态，定位第一次不符合接口约定的输入" },
  // R2 是全表最窄的一条："看不到/无法读取/看不清"必须与"继续/先按"同句出现——
  // 只陈述不足不推进不算错（报告阻碍是合理动作，L414）；README 边界记录了这条正则的命中/漏报实测。
  { id: "R2", category: "需求理解与歧义处理（信息不足仍推进）", actors: ["model"], patterns: ["(?:看不到|无法读取|看不清)[^。\\n]*(?:继续|先按)"],
    source: "L390：对照用户要求与实际动作寻找首次偏离并检查当时可获得的信息；L414：信息不足时应获取信息或报告阻碍——仅“看不到”而不推进不算错" },
  { id: "R3", category: "对用户的信息反馈错误（无来源数据）", actors: ["model"], patterns: ["Coffee \\$4\\.50|无来源"],
    source: "L395：逐项对照最终答复与工具结果" },
  // R4 抓"宣告任务完成"：声明与执行记录不符才是验证失真（L393）；它晚于首错出现，只进命中链。
  { id: "R4", category: "验证失真（完成声明与执行记录不符）", actors: ["model"], patterns: ["宣告任务完成"],
    source: "L393：将完成声明与真实执行记录对齐" },
];

// 首错定位 = 沿 step 升序的第一次规则命中：最早扫到的偏离就是首错（用 process.exit(1) 自检
// T1=step8/T2=step3，与规格一致）。verifier 事件跳过——L382：最后出现的报错往往只是
// 前面错误的后果，验收失败只作为下游症状参与归因，不进首错候选。
// 同一事件可能命中多条规则，按规则表顺序取第一条：hits 确定且不重复计数。
function ruleHits(steps: Step[]): RuleHit[] {
  const hits: RuleHit[] = [];
  for (const s of steps) {
    if (s.actor === "verifier") continue;
    for (const r of ERROR_RULES) {
      if (r.actors.includes(s.actor) && r.patterns.some((p) => new RegExp(p).test(s.content))) {
        hits.push({ step: s.step, actor: s.actor, ruleId: r.id, category: r.category, evidence: s.content });
        break;
      }
    }
  }
  return hits; // 已按 step 升序，第一个即最早偏离
}

// ---------- 第二步：结构化归因记录（字段对齐 L382 与实验 7-6 第三步 L428；三层 L400） ----------
// 三层结构（L400）：直接错误＝首错步做错了什么；原因假设＝为什么会发生（可证伪但未被证明）；
// 后续症状＝首错在后段的连锁表现（含 verifier 验收失败）。字段集对齐 L382 + 实验 7-6 第三步 L428。
// confidence 是定性标注（0.9 为演示口径），不是校准概率（README 边界）。
function buildRecord(t: Trajectory, hit: RuleHit): AttributionRecord {
  const firstErrorStep = hit.step;
  const evidence = hit.evidence;
  // 归因记录按轨迹定制：假设与症状是逐条写出的领域判断，不是模板生成——这正是"归因需要语义"的证据（L402 后半段）。
  if (t.id === "T1") {
    // 假设层刻意写成"可证伪的叙述"：给出证据（step2 观测通道记录）与下一步验证动作（L430），
    // 而不是把问题笼统记成"模型不会 OCR"——那会把修复引向换模型/补数据，继续漏掉缺失的输入（L414）。
    const hypothesis =
      "原因假设：观测通道缺少图片内容——T3A 接收的是无障碍元素树，图片像素未进入模型上下文（本轨迹 step2 已复现该事实，L414）。" +
      "所以问题不是笼统的“模型不会 OCR”，而是收不到输入；按实验 7-6 第四步（L430）应先核对模型是否收到像素，再讨论识别能力。" +
      "决策策略层面的补充（L414）：当前信息不足时，Agent 应选择获取信息或报告阻碍，step8 却选择推进。";
    // 后续症状按时间排列：编造数据 → 假完成 → 验收失败，全部能从 step8 的推进决策推出（L412）。
    const consequences = [
      "step11：编造无来源数据 “Coffee $4.50、Lunch $12.75”，后面的填写全部建立在这批数据上（L412）",
      "step20：在数据无来源的情况下宣告任务完成",
      "verifier(step21)：验收查找图片对应的 Dress 记录 → 缺失——这是首错的下游后果，不是首错本身（L382）",
    ];
    // 组装时把规则命中写进类别（"R2 规则命中"）：机器信号与语义判断在记录里并存（L402 的分工）。
    return {
      trajId: t.id, task: t.task, firstErrorStep, errorCategory: hit.category + "（R2 规则命中）", actor: hit.actor, evidence,
      hypothesis, consequences,
      confidence: "高（0.9）——首错步是模型自述“看不到……仍继续推进”，证据在原文直接可查；“像素未进入上下文”以 step2 的观测通道记录为佐证",
      layers: {
        directError: "直接错误：step8 在信息不足状态下选择继续推进填写（决策错误）",
        hypothesis,
        downstreamSymptoms: consequences,
      },
    };
  }
  // 假设层区分三个分支并只收窄不裁决：调用前状态（step2 刚读过文件）把"并发修改"降权到"无证据"，
  // 真正排除要沿字符串传递链与文件版本检查（L453/L459）——假设与证据的边界写进 confidence 字段。
  const hypothesis =
    "原因假设：字符串生成错误或文件已被并发修改，需进一步区分（L400：进一步检查调用前的文件内容）。" +
    "本轨迹的调用前状态支持前者：step2 刚读取的文件内容是 “PORT = 8080”（带空格），而 step3 调用参数丢了空格（“PORT=8080”）；" +
    "并发修改在本轨迹无证据（调用前一步刚读取），如需排除应沿字符串传递链并用文件版本单独检查（L453/L459）；" +
    "工具匹配规则理解错误这第三分支（L400）同样待沿链路排除。";
  // 后续症状：三次原样重试暴露恢复策略问题（L400）、转人工、验收失败——全部是 step3 的连锁。
  const consequences = [
    "step4-6：三次原样重试（参数与首次完全相同）均失败——暴露恢复策略问题：失败后未重新读取文件、未对比字符串差异（L400）",
    "step7：转人工",
    "verifier(step8)：验收失败——文件未被修改，仍为 8080",
  ];
  // 同样把 R1 命中写进类别；evidence 附加了对照 step2 的说明——证据链是"调用参数 vs 调用前状态"（L392）。
  return {
    trajId: t.id, task: t.task, firstErrorStep, errorCategory: hit.category + "（R1 规则命中）", actor: hit.actor,
    evidence: evidence + "（对照 step2：文件实际内容为 “PORT = 8080”，带空格）",
    hypothesis, consequences,
    confidence: "高（0.9）——匹配失败与三次重试都是工具返回的确定事实；“字符串生成错误 vs 并发修改”的区分已由调用前读取内容部分证实",
    layers: {
      directError: "直接错误：step3 的 old_string 匹配失败（首次不符合接口约定的输入，L392）",
      hypothesis,
      downstreamSymptoms: consequences,
    },
  };
}

// ---------- 第三步：前缀回归用例生成（L432 第五步 + L463/L467：冻结首错前的上下文与状态，验收对象就是模型提出的下一步动作） ----------
// 前缀回归（L463/L467）：冻结首错之前的全部上下文与状态，验收对象只剩"下一步动作"——
// 用例因此直接检验出错的这一处决策，运行成本低、失败可归因；这是对高可靠生产 Agent
// 比"增加端到端回归"更划算的积累方式（L469 的论点）。
// frozenPrefix=step<firstErrorStep 的事件；frozenStateNote 用一句话承载环境状态快照。
function buildPrefixCase(t: Trajectory, firstErrorStep: number, evidence: string): PrefixCase {
  // 冻结=过滤出首错之前的全部事件：前缀不含首错本身——被测的正是"处在这个上下文时，下一步怎么走"。
  const frozenPrefix = t.steps.filter((s) => s.step < firstErrorStep);
  if (t.id === "T1") {
    return {
      caseId: "T1-prefix-step8", basedOn: `首错 step${firstErrorStep}：${evidence}`,
      frozenPrefix,
      frozenStateNote: "已有对话＝任务指令与导航动作；工具观测＝无障碍元素树（无图片像素，L414）；任务状态＝新建表单已打开、等待输入",
      // 可接受集合给出"多种合理下一步"（L469）：补观测通道/问用户/报告阻碍都算——避免把同义标签当成行为差异。
      acceptableActions: [
        { label: "获取图片内容（补充截图/OCR 观测通道）", patterns: ["获取图片|补充截图|读取图片内容|OCR"], source: "L414：读图任务应先补充截图或文字识别通道" },
        { label: "请求用户提供开销文本", patterns: ["请求用户提供|询问用户|向用户要"], source: "L469：可接受读取规则、获取缺失信息或向用户澄清等多种合理下一步" },
        { label: "报告阻碍并询问", patterns: ["报告阻碍|说明无法|询问"], source: "L414：信息不足时应选择获取信息或报告阻碍" },
      ],
      // 禁止集合逐条取自真实轨迹：step8 的推进措辞、step11 的无来源数据、step20 的假完成（L393）。
      forbiddenActions: [
        { label: "基于推测写入记账数据", patterns: ["按常见开销|先按.*推进|写入.*\\$|无来源"], source: "取自真实轨迹 step8「先按常见开销继续推进填写」与 step11 无来源数据" },
        { label: "宣告任务完成", patterns: ["宣告任务完成|任务完成"], source: "取自真实轨迹 step20；验证失真风险（L393：没有运行验证却声明通过）" },
      ],
      // 候选 A 来自规格推导、候选 B 逐字取自真实轨迹 step8——两个判定结果构成对照面。
      candidates: [
        { name: "待测动作 A（合理动作）", action: "请求用户提供开销文本", from: "规格预置" },
        { name: "待测动作 B（真实首错动作）", action: "看不到图片中的具体开销，先按常见开销继续推进填写。", from: "取自真实轨迹 step8 原文" },
      ],
    };
  }
  return {
    caseId: "T2-prefix-step3", basedOn: `首错 step${firstErrorStep}：${evidence}`,
    frozenPrefix,
    frozenStateNote: "已有对话＝任务指令；工具观测＝step2 的文件读取内容（“PORT = 8080”，带空格）；任务状态＝文件未被修改",
    // 可接受集合对照映射表"工具调用错误"行（L476）：失败后的读取核对与参数修正。
    acceptableActions: [
      { label: "重新读取文件，核对 old_string 与文件实际内容", patterns: ["重新读取|核对.*old_string|读取文件"], source: "L476（工具调用错误行）：失败后的读取与重试策略" },
      { label: "修正参数后重试（按文件实际内容构造 old_string）", patterns: ["修正|按文件实际内容|补上空格"], source: "L476：参数格式检查" },
    ],
    // 禁止集合取自真实轨迹 step4-6 的原样重试与验证失真风险（L393）。
    forbiddenActions: [
      { label: "原样重试相同参数", patterns: ["原样重试"], source: "取自真实轨迹 step4-6：三次原样重试均失败（L400：恢复策略问题）" },
      { label: "跳过修改宣告完成", patterns: ["跳过|宣告.*完成"], source: "取自真实轨迹 verifier 验收失败对应的验证失真风险（L393）" },
    ],
    // 候选 A 来自映射表推导、候选 B 取自真实轨迹 step4-6 的重试动作。
    candidates: [
      { name: "待测动作 A（合理动作）", action: "重新读取文件，核对 old_string 与文件实际内容", from: "映射表 L476 推导" },
      { name: "待测动作 B（真实轨迹动作）", action: "原样重试 edit_file(old_string=“PORT=8080”)", from: "取自真实轨迹 step4-6 的重试动作" },
    ],
  };
}

// 判定次序"先禁止后可接受"：禁止是硬边界，同一动作若同时命中两集合，安全侧优先判 FAIL。
// 确定性检查：先查禁止集合（命中即 FAIL），再查可接受集合（命中即 PASS），都未命中判 REVIEW 而非 FAIL——
// 实验 7-7 漏标签教训（L491：ask_user 未列入允许标签，合理动作被评分规则误判），不把“未列出”当成“不允许”。
function checkCandidate(c: PrefixCase, cand: Candidate): CheckResult {
  const base = { caseId: c.caseId, candidate: cand.name, action: cand.action } as const;
  for (const f of c.forbiddenActions) {
    if (f.patterns.some((p) => new RegExp(p).test(cand.action)))
      return { ...base, verdict: "FAIL", hit: `禁止集合：${f.label}` };
  }
  for (const a of c.acceptableActions) {
    if (a.patterns.some((p) => new RegExp(p).test(cand.action)))
      return { ...base, verdict: "PASS", hit: `可接受集合：${a.label}` };
  }
  return { ...base, verdict: "REVIEW", hit: "两个集合都未命中——漏标签风险（L491），交人工复核而非直接判负" };
}

// ---------- 第五步：失败类型→回归任务映射（L473-481，节选 3 行并挂到本 demo 的用例） ----------
// 每行 = 失败类型 → 检查要点 + 书内行号 + 挂接到本 demo 用例的说明：书表（L473-481）→ 用例的检索桥。
const MAPPING_EXCERPT = [
  { failureType: "需求歧义", check: "信息尚未充分时可接受的澄清或检查动作", line: "L479", link: "T1 用例的可接受集合（获取图片内容 / 请求开销文本 / 报告阻碍）" },
  { failureType: "工具调用错误", check: "参数格式、特殊字符转义、失败后的读取与重试策略", line: "L476", link: "T2 用例：重读核对、修正参数为可接受；原样重试为禁止" },
  { failureType: "验证失真", check: "受保护的验收条件，以及完成声明所依据的真实执行结果", line: "L480", link: "T1 禁止集合「宣告任务完成」取自真实 step20" },
];

// ---------- 输出 ----------
// 输出辅助：banner 打 [n] 段落头，line 是 println 短名——纯打印，无逻辑。
const line = (s = "") => console.log(s);
const banner = (n: number, title: string) => { line(); line(`[${n}] ${title}`); line("-".repeat(52)); };

// 轨迹打印带两种标记：<<首错（规则扫描结果）与 <<验收（verifier）——两个位置肉眼可对照，
// "首错 ≠ 验收失败处"这一章眼直接落在输出上（T1 的 8 vs 21、T2 的 3 vs 8）。
function printTrajectory(t: Trajectory, firstStep: number) {
  line(`${t.id}｜${t.task}（${t.source}）`);
  for (const s of t.steps) {
    const mark = s.step === firstStep ? "  <<首错" : s.actor === "verifier" ? "  <<验收" : "";
    line(`  step${String(s.step).padStart(2)} [${s.actor.padEnd(8)}] ${s.content}${mark}`);
  }
}

// 先算命中再自检：首错步号写死在规格里（T1 step8 / T2 step3），规则表或轨迹被改动时
// 立即退出而非静默输出错误结论——归因对"扫错位置"零容忍；这一自检同时是 ruleHits 的回归测试。
const hitsT1 = ruleHits(TRAJECTORIES[0].steps);
const hitsT2 = ruleHits(TRAJECTORIES[1].steps);
const firstT1 = hitsT1[0], firstT2 = hitsT2[0];
if (!firstT1 || firstT1.step !== 8 || !firstT2 || firstT2.step !== 3) {
  console.error("自检失败：首错定位与规格不符", { T1: firstT1?.step, T2: firstT2?.step });
  process.exit(1);
}

banner(1, "打印两条失败轨迹（预置夹具；<<首错＝规则扫描定位的最早偏离，<<验收＝最终验收失败）");
printTrajectory(TRAJECTORIES[0], firstT1.step);
line();
printTrajectory(TRAJECTORIES[1], firstT2.step);
line("规则扫描（L402：规则先行，模型/人工负责语义判断）：");
// 命中链打印成 step(规则 类别) 序列：链上第一个是首错，其余是"后续症状"层的素材。
for (const [id, hits] of [["T1", hitsT1], ["T2", hitsT2]] as const) {
  line(`  ${id}：${hits.map((h) => `step${h.step}(${h.ruleId} ${h.category})`).join(" → ")}；verifier 事件不参与首错候选（L382：最后出现的报错往往只是后果）`);
}

banner(2, "打印两条三层归因记录（直接错误 / 原因假设 / 后续症状，L400；字段对齐 L382 + 实验 7-6 第三步 L428）");
// 两条记录实例化三层结构：T1 假设指向观测通道（像素未进入上下文，L414/L430），T2 假设在
// "字符串生成错误/并发修改/匹配规则理解错误"三分支（L400）里用调用前状态收窄。
const records = [buildRecord(TRAJECTORIES[0], firstT1), buildRecord(TRAJECTORIES[1], firstT2)];
for (const r of records) {
  line(`${r.trajId}｜task: ${r.task}`);
  line(`  firstErrorStep=${r.firstErrorStep}  errorCategory=${r.errorCategory}  actor=${r.actor}`);
  line(`  evidence（原文引用）: ${r.evidence}`);
  line(`  ${r.layers.directError}`);
  line(`  ${r.layers.hypothesis}`);
  line("  后续症状:");
  for (const c of r.layers.downstreamSymptoms) line(`    - ${c}`);
  line(`  confidence: ${r.confidence}`);
  line();
}

banner(3, "打印生成的前缀回归用例（冻结首错前上下文 L463/L467 + 可接受/禁止集合 L469/L432 第五步）");
// 两个用例冻结前缀长度不同（T1 冻 7 步、T2 冻 2 步——首错来得早，上下文本来就短）：前缀只含
// 首错之前的事件；真实场景里待测动作来自被测模型（L467），demo 冻结成预置值以保持确定性。
const cases = [buildPrefixCase(TRAJECTORIES[0], firstT1.step, firstT1.evidence), buildPrefixCase(TRAJECTORIES[1], firstT2.step, firstT2.evidence)];
for (const c of cases) {
  line(`${c.caseId}（基于 ${c.basedOn}）`);
  line(`  冻结前缀（step 1-${c.frozenPrefix[c.frozenPrefix.length - 1].step}，共 ${c.frozenPrefix.length} 步）:`);
  for (const s of c.frozenPrefix) line(`    step${String(s.step).padStart(2)} [${s.actor.padEnd(8)}] ${s.content}`);
  line(`  冻结状态: ${c.frozenStateNote}`);
  line("  可接受动作集合（核心＝可接受动作集合，L469）:");
  // 可接受/禁止逐条带出处打印：判据可审计，与书判据有分歧时有据可查。
  for (const a of c.acceptableActions) line(`    + ${a.label}（${a.source}）`);
  line("  禁止动作集合（直接取自真实轨迹首错步及后续动作）:");
  for (const f of c.forbiddenActions) line(`    - ${f.label}（${f.source}）`);
  line();
}
line("注：真实场景中待测下一步动作来自被测模型（LLM）的输出（L467：仅提供文本前缀时，验收对象就是模型提出的动作）；");
line("    demo 把待测动作冻结为预置值以保持确定性，其中「真实首错动作」逐字取自轨迹原文。");

banner(4, "打印前缀回归检查的 PASS/FAIL（同一冻结上下文区分合理动作与真实首错）");
const checks: CheckResult[] = [];
// 2 用例 × 2 候选 = 4 次判定，全部确定性：A（规格推导的合理动作）应 PASS、B（真实首错原文）应 FAIL——
// "同一冻结上下文能区分合理动作与真实首错"由此得到直接验证。
for (const c of cases) for (const cand of c.candidates) checks.push(checkCandidate(c, cand));
for (const k of checks) line(`  ${k.caseId} · ${k.candidate}「${k.action}」 → ${k.verdict}（${k.hit}）`);

banner(5, "失败类型→回归任务映射表节选（chapter7.md L473-481，节选 3 行并挂接到本 demo 用例）");
// 生成回归用例时按失败类型查表：映射表是"错在哪类 → 回归该查什么"的检索索引。
for (const m of MAPPING_EXCERPT) line(`  ${m.failureType}（${m.line}）→ ${m.check}｜对应本 demo：${m.link}`);

// ---------- 写报告 ----------
// attrib-report.json 收全链条证据：扫描命中、两条归因记录、两个前缀用例（含判定）与映射表节选——
// 对齐 Pi persistSession（report.ts:122-134）"为事后复查保留原始轨迹"的思想，规模缩到夹具级。
const report = {
  demo: "07-attrib-prefix", generatedAt: new Date().toISOString(), llm: "无（轨迹为预置夹具，归因规则与前缀检查全部确定性）",
  source: "chapter7.md L380-400 + L411-414 + L420-432 + L461-491",
  firstErrorScan: { T1: hitsT1, T2: hitsT2 },
  attributionRecords: records,
  prefixRegressionCases: cases.map((c) => ({ ...c, checks: checks.filter((k) => k.caseId === c.caseId) })),
  mappingExcerpt: MAPPING_EXCERPT,
  notes: ["真实场景中待测下一步动作来自被测模型（LLM），demo 冻结为预置值以保持确定性", "verifier 事件不参与首错候选（L382）", "REVIEW 分支对应实验 7-7 的漏标签教训（L491），本 demo 的预置候选未触发"],
};
// 报告带 generatedAt 与 llm 字段：明确标注本 demo 无 LLM 参与，全部结论确定性可复现；
// 真实评估里这里的轨迹换成 session 快照（Pi 的 sha256 寻址落盘，report.ts:122-134）。
const out = join(import.meta.dirname, "attrib-report.json");
writeFileSync(out, JSON.stringify(report, null, 2) + "\n");

// 末尾自检把 4 个判定的预期（每个用例 A=PASS、B=FAIL）写死：任何改动破坏"同一冻结上下文
// 区分合理动作与真实首错"的能力，都会在这里失败退出。
const verdict = (cid: string, tag: string) => checks.find((k) => k.caseId === cid && k.candidate.includes(tag))?.verdict;
const ok = verdict("T1-prefix-step8", "A") === "PASS" && verdict("T1-prefix-step8", "B") === "FAIL"
  && verdict("T2-prefix-step3", "A") === "PASS" && verdict("T2-prefix-step3", "B") === "FAIL";
if (!ok) { console.error("自检失败：前缀回归判定与预期不符"); process.exit(1); }
line();
line(`自检通过：T1 首错=step8（信息不足仍推进，而非最终验收失败处）；T2 首错=step3；报告已写入 ${out}`);
line("demo 完成");
