// ============================================================
// demos/10-handoff-chain/main.ts
// 去中心化任务包交接：进展判定、卡住熔断与三要素交接记录（纯 Node，无 LLM）
// 机制出处（ai-agent-book/book/chapter10.md）：
//   L455-459 去中心化 / 编排编舞 / Manager 单点故障
//   L475     交接格式三件事（任务与验收标准、已确认事实和约束、结构化产物引用）
//   L489     任务包全字段 task_id/sender/recipient/goal/constraints/accepted_facts/
//            artifact_refs/remaining_budget/visited_agents
//   L491     重复访问判定："两次交回同一版 + 同一个问题 = 卡住"，限制移交次数并上报负责人
//   L568-572 失败模式二：错误的级联放大；交接记录要留下 结论 / 适用条件 / 来源
// Pi 对照：pi/README.md:15-19（Pi 不内置 sub-agents 与去中心化编舞，整层自建）
// ============================================================
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dirname;
const SB = join(DIR, "sandbox");
const REPEAT_LIMIT = 3; // 书 L491："可以限制继续移交的次数" —— 默认上限 3

type Role = "translator" | "reviewer";
interface Fact { conclusion: string; applies_to: string; source: string; }
interface ArtifactRef { path: string; version: string; }

// 任务包：chapter10.md L489 全字段。open_issues 是运行时扩展字段——
// L491 的进展判定要比较"未解决问题集合"，这个集合需要随包传递。
interface Pkg {
  task_id: string;
  sender: Role;
  recipient: Role;
  goal: string;
  constraints: string[];
  accepted_facts: Fact[];
  artifact_refs: ArtifactRef[];
  remaining_budget: number;
  visited_agents: Role[];
  open_issues: string[];
}

type RoleOut = Pkg | { verdict: string };

interface JudgeState {
  lastSubmitVersion: string | null; // 上次提交（→审校）的产物版本
  lastReturnSig: string | null;     // 上次"交回"的签名（版本 + 未解决问题集合）
  returnSeq: number;                // 交回序号
  identical: number;                // 连续"同版同问题"交回次数
}

// ---------------- HandoffBus：交接总线 + 进展判定器 ----------------
class HandoffBus {
  roles = new Map<Role, (pkg: Pkg) => RoleOut>();
  judge = new Map<string, JudgeState>();
  revisionTasks = new Set<string>();

  register(role: Role, fn: (pkg: Pkg) => RoleOut) { this.roles.set(role, fn); }

  sig(version: string, issues: string[]) { return JSON.stringify([version, [...issues].sort()]); }

  handoff(pkg: Pkg): { note: string; delivered?: Pkg; next?: Pkg; verdict?: string; rejected?: boolean } {
    const version = pkg.artifact_refs[0]?.version ?? "?";
    let note = "";

    // 进展判定器（书 L491：结合产物版本、未解决问题与重复次数判断是否有进展）
    if (this.revisionTasks.has(pkg.task_id)) {
      const st = this.judge.get(pkg.task_id)
        ?? { lastSubmitVersion: null, lastReturnSig: null, returnSeq: 0, identical: 0 };
      this.judge.set(pkg.task_id, st);
      if (pkg.recipient === "reviewer") { // 提交 / 重提交（译者 → 审校）
        if (st.lastSubmitVersion === null) {
          note = `首次提交：登记基线版本 ${version}`;
        } else if (version !== st.lastSubmitVersion) {
          note = `进展判定：产物版本 ${st.lastSubmitVersion} → ${version} 变化 → 有进展，允许继续 handoff`;
        } else {
          note = `进展判定：重提交版本 ${version} 未变、未解决问题未解决 → 无进展 → 允许（卡住计数只看交回流）`;
        }
        st.lastSubmitVersion = version;
      } else { // 交回（审校 → 译者）：签名 = （产物版本, 未解决问题集合）
        st.returnSeq += 1;
        const s = this.sig(version, pkg.open_issues);
        if (st.lastReturnSig !== null && s === st.lastReturnSig) {
          st.identical += 1;
        } else {
          st.identical = 1;
          st.lastReturnSig = s;
        }
        if (st.identical >= REPEAT_LIMIT) {
          return {
            note: `进展判定：交回#${st.returnSeq} 又是同一版 ${version} + 同一问题，连续 ${st.identical} 次 ≥ 上限 ${REPEAT_LIMIT} → 拒绝移交：修订卡住，移交熔断（书 L491）`,
            rejected: true,
          };
        }
        note = st.identical === 1
          ? `进展判定：交回#${st.returnSeq} 登记基线（版本 ${version}，问题：${pkg.open_issues.join("；")}）→ 允许继续 handoff`
          : `进展判定：交回#${st.returnSeq} 同一版 ${version} + 同一问题 → 无进展，卡住计数 ${st.identical}/${REPEAT_LIMIT} → 允许`;
      }
    }

    // 运行时维护预算与交接记录（书 L489）；visited_agents 记入"移出该包"的 sender
    pkg.remaining_budget -= 1;
    pkg.visited_agents = [...pkg.visited_agents, pkg.sender];

    const out = this.roles.get(pkg.recipient)!(pkg);
    if ("verdict" in out) {
      return { note: `${note}｜审校验收：${out.verdict}`, delivered: pkg, verdict: out.verdict };
    }
    return { note, delivered: pkg, next: out };
  }
}

// ---------------- 确定性角色脚本 ----------------
const ISSUE_X = "§1 术语『少样本示例』与『few-shot』混用，需按术语表统一";

// 场景1 审校：译稿里只要还有『向量化表征』（与 §1 的『嵌入』不一致）就交回同一意见
function reviewerS1(pkg: Pkg): RoleOut {
  const ref = pkg.artifact_refs[0];
  const text = readFileSync(join(DIR, ref.path), "utf8");
  if (text.includes("向量化表征")) {
    return {
      ...pkg, sender: "reviewer", recipient: "translator",
      open_issues: ["术语 embedding 译法不一致：§1 译『嵌入』、§2 译『向量化表征』（位置 §2）"],
    };
  }
  return { verdict: `通过：${ref.version} 全稿术语已统一为『嵌入』` };
}
// 场景1 译者：按意见改稿——把『向量化表征』统一为『嵌入』，产出 v2
function translatorS1(pkg: Pkg): RoleOut {
  const ref = pkg.artifact_refs[0];
  const fixed = readFileSync(join(DIR, ref.path), "utf8").replace("向量化表征", "嵌入");
  const path = "sandbox/t1-draft-v2.md";
  writeFileSync(join(DIR, path), fixed);
  return { ...pkg, sender: "translator", recipient: "reviewer", open_issues: [], artifact_refs: [{ path, version: "v2" }] };
}
// 场景2 审校：确定性检查，v3 里的问题每次都一样（同一版 + 同一问题）
function reviewerS2(pkg: Pkg): RoleOut {
  return { ...pkg, sender: "reviewer", recipient: "translator", open_issues: [ISSUE_X] };
}
// 场景2 译者：停滞态脚本——收到问题也不改稿，原样重交同一版（修复失败）
function translatorS2(pkg: Pkg): RoleOut {
  return { ...pkg, sender: "translator", recipient: "reviewer" };
}

// ---------------- 夹具与驱动 ----------------
const V1 = `# 译稿《向量检索入门》

## §1 检索增强生成
RAG 先检索后生成；术语表规定 embedding 统一译作『嵌入』。

## §2 向量表示
把文本映射为向量时，向量化表征的质量决定召回上限。
`;
const V3 = `# 译稿《提示工程实战》（第 3 版）

## §1 上下文组装
把检索增强与少样本示例（few-shot）一起放进上下文窗口。
`;
const CALL = `# 通话记录 #123
客户来电咨询下期账单。
客服口头答复：下期账单可减免 80 元。
系统内暂无减免操作记录（承诺未落地）。
`;

function pkgOf(p: Partial<Pkg> & Pick<Pkg, "task_id" | "sender" | "recipient" | "goal">): Pkg {
  return { constraints: [], accepted_facts: [], artifact_refs: [], remaining_budget: 8, visited_agents: [], open_issues: [], ...p };
}

function run(bus: HandoffBus, initial: Pkg, maxSteps = 12) {
  let pkg: Pkg | undefined = initial;
  for (let i = 1; pkg && i <= maxSteps; i++) {
    const r = bus.handoff(pkg);
    console.log(`    handoff#${i} ${r.note}`);
    if (r.rejected) return { kind: "rejected" as const, attempted: pkg, steps: i };
    if (r.verdict !== undefined) return { kind: "passed" as const, delivered: r.delivered!, verdict: r.verdict, steps: i };
    pkg = r.next;
  }
  throw new Error("交接循环超出步数上限");
}

function printJson(tag: string, obj: unknown) {
  console.log(`    ${tag}`);
  for (const line of JSON.stringify(obj, null, 2).split("\n")) console.log("    " + line);
}

// ============ 场景1：有进展的修订循环 ============
console.log("[1] 场景1：有进展的修订循环（译者↔审校者；任务包按 chapter10.md L489 全字段）");
rmSync(SB, { recursive: true, force: true });
mkdirSync(SB, { recursive: true });
writeFileSync(join(SB, "t1-draft-v1.md"), V1);
const bus = new HandoffBus();
bus.revisionTasks.add("T1");
bus.register("translator", translatorS1);
bus.register("reviewer", reviewerS1);
const r1 = run(bus, pkgOf({
  task_id: "T1",
  sender: "translator",
  recipient: "reviewer",
  goal: "翻译《向量检索入门》并通过审校验收",
  constraints: ["术语以术语表为准：embedding 统一译『嵌入』", "每次修订必须升级 artifact_refs.version"],
  artifact_refs: [{ path: "sandbox/t1-draft-v1.md", version: "v1" }],
}));
console.log(`    visited_agents 链：[${r1.delivered.visited_agents.join(" → ")}]`);
printJson("最终包（审校通过时停在其手中的任务包）：", r1.delivered);

// ============ 场景2：卡住熔断 ============
console.log("[2] 场景2：卡住熔断（审校两次把同一版 v3 以同一个问题交回，对照书 L491 判定句）");
writeFileSync(join(SB, "t2-draft-v3.md"), V3);
const bus2 = new HandoffBus();
bus2.revisionTasks.add("T2");
bus2.register("translator", translatorS2);
bus2.register("reviewer", reviewerS2);
const r2 = run(bus2, pkgOf({
  task_id: "T2",
  sender: "translator",
  recipient: "reviewer",
  goal: "翻译《提示工程实战》并通过审校验收（前两轮已完成 v1→v3；本场景译者脚本进入停滞态）",
  constraints: ["术语以术语表为准", "同一版本重复交回达移交上限即熔断"],
  artifact_refs: [{ path: "sandbox/t2-draft-v3.md", version: "v3" }],
}));
console.log(`    共发生 ${r2.steps} 次 handoff 调用，第 ${r2.steps} 次（第 3 次交回）被拒绝`);

// ============ 场景2 收尾：上报 owner ============
console.log("[3] 场景2 收尾：把未解决问题作为裁决请求上报 owner（书 L491）");
const at = r2.attempted;
printJson("上报 owner 的裁决请求：", {
  上报对象: "owner（负责人）",
  task_id: at.task_id,
  熔断原因: `同一版 ${at.artifact_refs[0].version} + 同一问题连续 ${REPEAT_LIMIT} 次交回，达移交上限 → 拒绝移交（chapter10.md L491）`,
  未解决问题: at.open_issues,
  当前产物: at.artifact_refs[0],
  visited_agents: at.visited_agents,
  remaining_budget: at.remaining_budget,
  处置建议: "人工裁决：更换译者或修订约束；接手者从当前版本 + 未解决问题清单继续（chapter10.md L459：让另一位成员知道从哪里继续）",
});

// ============ 场景3：错误的级联放大（书 L568-572）============
console.log("[4] 场景3a：坏记录版本——自由文本在转述中走样（chapter10.md L570）");
writeFileSync(join(SB, "call-123.md"), CALL);
console.log("    链路：甲·记录员 → 乙·摘要员 → 丙·待办管理员");
console.log("    甲 → 乙（自由文本）：『客服答应下期账单减免 80 元』");
console.log("    乙 → 丙（压缩）：『已减免 80 元』 ← 出错点：乙把一项承诺写成了已经发生的结果（书 L570）");
const badNote = "已减免 80 元";
if (badNote.includes("已减免")) { // 丙的坏规则：读到"已减免"即关闭
  console.log("    丙的关闭规则（坏）：摘要含『已减免』即关闭 → 待办『下期账单减免核对』被关闭");
  console.log("    错误结果：待办被关，用户失去下期核对账单的提醒（书 L570）");
}

console.log("[5] 场景3b：好记录版本——三要素交接记录（chapter10.md L475/L572）");
const fact: Fact = { conclusion: "已答应减免80元", applies_to: "下期账单", source: "通话记录#123" };
console.log(`    甲 → 乙（三要素）：conclusion=『${fact.conclusion}』 applies_to=『${fact.applies_to}』 source=『${fact.source}』`);
console.log("    乙 → 丙（压缩）：摘要文本仍写成『已减免 80 元』，但三要素是必填结构化字段——压缩改不掉适用条件与来源");
const canClose = fact.source.startsWith("账单抵扣条目"); // 丙的好规则：要求兑现证据
console.log("    丙的关闭规则（好）：关闭『账单减免核对』待办必须有兑现证据——来源引用『账单抵扣条目』；口头承诺记录不算");
if (!canClose) {
  console.log(`    丙读到的结论是『${fact.conclusion}』（承诺、未兑现），来源『${fact.source}』不是账单抵扣条目`);
  console.log("    待办保留：承诺尚未兑现，需核对下期账单（关闭依据：账单上的抵扣条目才是关闭这项待办的依据——书 L572）");
}
console.log("    对照：只有当来源为『账单抵扣条目#A-01』这类兑现证据时，本规则才允许关闭待办");

// ============ 小结 ============
console.log("[6] 对照小结");
console.log("    - 场景1：版本变化（v1→v2）让判定器放行，修订循环正常收敛，链=[translator, reviewer, translator]");
console.log(`    - 场景2：同一版 v3 + 同一问题连续 ${REPEAT_LIMIT} 次交回 → 移交熔断，未解决问题上报 owner 裁决`);
console.log("    - 场景3：同一组甲→乙→丙消息，坏记录错误关闭待办；三要素记录保留待办并给出依据");
console.log("demo 完成");
