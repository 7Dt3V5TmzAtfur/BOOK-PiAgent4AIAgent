// 03-executable-memory —— User as Code：事实日志 → 类型化状态检查点 → 三个纯函数
// 对应《ai-agent-book》chapter3.md §进阶知识表示形态：可执行代码（L120-199）。
// 全确定性 demo：无 LLM、零依赖、内置事实日志；node main.ts 直接运行。

// ---------- 机制地图 ----------
// ① append-only 事实日志（Fact{seq,type,payload,source,at}）：只追加、不改写——旧值永远在日志里，与 03-memory 的 UPDATE 覆盖形成对照；
// ② checkpoint：按序折叠日志重建类型化状态，纯函数、无随机无时钟，同一日志必得同一结果（书 chapter3.md:124"可复现、可测试"）；
// ③ 聚合/冲突/约束三个纯函数：把日期比较、集合比对这类确定性计算从模型心算移交给代码（书 chapter3.md:122/124）；
// ④ 改状态 = 追加一条事实再重折叠（见 [6] 护照换发重算告警），而不是原地 UPDATE。

// ---------- 类型定义（对应书 L130-158 的 Python dataclass） ----------
// 类型是业务约束的载体：字段名即口径（expiryDate 的 "YYYY-MM-DD"、isInternational 的过滤口径）；
// demo 用 TS interface 一一复刻书 chapter3.md:130-158 的 Python dataclass，便于逐字段对照阅读。
interface PassportInfo {
  number: string;
  country: string;
  expiryDate: string; // "YYYY-MM-DD"，书 L138 expiry_date
}
interface Trip {
  destination: string;
  departureDate: string; // "YYYY-MM-DD"，书 L143 departure_date
  isInternational: boolean; // 书 L144 is_international
}
interface Medication {
  name: string;
  drugClass: string;
}
interface Allergy {
  name: string;
  drugClass: string;
}
// 书 L146-149 的 UserState 只有 passport + trips；冲突检查（书 L170-182）用的
// HealthProfile 在 demo 里并入同一条日志，checkpoint 一并重建。
interface UserState {
  passport: PassportInfo | null;
  trips: Trip[];
}
// 用药与过敏两类记录都带 drugClass：它是冲突检查的连接键（书 chapter3.md:177 的相等判据）——
// 字段设计时就要想好"将来用什么算冲突"，否则检查阶段只能退回字面猜测。
interface HealthProfile {
  currentMedications: Medication[];
  allergies: Allergy[];
}
// Checkpoint = 一次折叠的产物：真实系统里它是可持久化的检查点对象，demo 里随算随用、不落盘。
interface Checkpoint {
  state: UserState;
  profile: HealthProfile;
}

// ---------- ① 事实日志 factLog（书 L126 第一阶段：先追加日志） ----------
// FactType 刻意分两类：passport_set/renewed 是"覆盖类"（新护照替代旧护照），trip/medication/allergy_added 是"追加类"
// （多一条是一条）——checkpoint 的折叠分支由这个分类决定；append-only 的价值：状态可以随时丢弃重建，历史永远可回溯。
type FactType =
  | "passport_set"
  | "passport_renewed"
  | "trip_added"
  | "medication_added"
  | "allergy_added";
// Fact 五字段 = "事实 + 证据"的最小完备集：seq 定顺序、type 定折叠行为、payload 是内容本体，
// source/at 留"从哪知道、何时知道"（书 chapter3.md:126）——可追溯性靠这五个字段的不可变性支撑。
interface Fact {
  seq: number;
  type: FactType;
  payload: object;
  source: string; // 书 L126：日志保留事实的来源
  at: string; // 以及变化过程（时间）
}

// 工厂函数只是省样板；入参顺序把 seq/type/payload/source/at 定成固定契约，读日志时无需猜字段含义。
function fact(seq: number, type: FactType, payload: object, source: string, at: string): Fact {
  return { seq, type, payload, source, at };
}

// 内置 8 条。内容复刻书例：护照 AB1234567/US/2025-02-18、Tokyo 2025-01-15（国际）、
// Paris 2025-06-10（国际）；#4 Chicago 国内行程为规格"8 条"要求下的补充数据，
// 用于展示聚合/约束的 isInternational 过滤，不影响书例任何数值；
// 用药×过敏共 4 个组合，其中恰好 1 对 drugClass 相同（Amoxicillin × Penicillin）。
// seq 单调递增即事件顺序，折叠严格按数组顺序进行——"同一组事实"必须连同顺序一起固定，可复现性才成立（书 chapter3.md:126）。
const BASE_LOG: Fact[] = [
  fact(1, "passport_set", { number: "AB1234567", country: "US", expiryDate: "2025-02-18" }, "对话轮次 3", "2024-11-05T09:12:00Z"),
  fact(2, "trip_added", { destination: "Tokyo", departureDate: "2025-01-15", isInternational: true }, "对话轮次 5", "2024-11-05T09:26:00Z"),
  fact(3, "trip_added", { destination: "Paris", departureDate: "2025-06-10", isInternational: true }, "订票确认邮件", "2024-11-20T14:03:00Z"),
  fact(4, "trip_added", { destination: "Chicago", departureDate: "2025-03-20", isInternational: false }, "对话轮次 7", "2024-12-01T10:41:00Z"),
  fact(5, "medication_added", { name: "Amoxicillin", drugClass: "penicillin" }, "对话轮次 9", "2024-12-10T08:30:00Z"),
  fact(6, "medication_added", { name: "Simvastatin", drugClass: "statin" }, "对话轮次 9", "2024-12-10T08:31:00Z"),
  fact(7, "allergy_added", { name: "Penicillin", drugClass: "penicillin" }, "对话轮次 12", "2024-12-18T11:00:00Z"),
  fact(8, "allergy_added", { name: "Sulfamethoxazole", drugClass: "sulfonamide" }, "对话轮次 12", "2024-12-18T11:01:00Z"),
];

// ---------- ② checkpoint：按序折叠日志，重建带类型的状态（书 L126 第二阶段） ----------
// 为什么用"日志 + 派生状态"而不直接存状态：状态可随时丢弃重建（恢复 = 重折叠）、可回溯（source/at 在日志里）、
// 可重算（换参数重跑纯函数即可）；代价是每次读要重折叠——demo 数据量小、代价可忽略，真实系统会定期折叠并持久化检查点。
// 折叠语义：覆盖类后者覆盖前者（体现"变化过程"），追加类一律累加（体现"来源可追溯"）。
function checkpoint(log: Fact[]): Checkpoint {
  const state: UserState = { passport: null, trips: [] };
  const profile: HealthProfile = { currentMedications: [], allergies: [] };
  // 单趟顺序扫描完成折叠；{...(p as PassportInfo)} 浅拷贝防止状态侧对象被意外改写、污染日志本体。
  for (const f of log) {
    const p = f.payload;
    if (f.type === "passport_set" || f.type === "passport_renewed") {
      state.passport = { ...(p as PassportInfo) }; // 换发/重设：后者覆盖前者
    } else if (f.type === "trip_added") {
      state.trips.push({ ...(p as Trip) }); // 其余类型一律追加
    } else if (f.type === "medication_added") {
      profile.currentMedications.push({ ...(p as Medication) });
    } else if (f.type === "allergy_added") {
      profile.allergies.push({ ...(p as Allergy) });
    }
  }
  return { state, profile };
}

// ---------- ③ 三个纯函数（照书实现） ----------
// 聚合统计：书 L160-168，计算某年登记的国际行程数量
// 为什么写成纯函数：统计口径（isInternational 过滤 + 年份取 departureDate 前四位，即书 chapter3.md:165）固定在代码里，
// 模型无需在长对话里逐条心算——书 chapter3.md:122/124 的分工：模型管语义理解，程序管定义清楚的计算，结果可复现可测试。
function countInternationalTrips(state: UserState, year: number): number {
  return state.trips.filter(
    (t) => t.isInternational && Number(t.departureDate.slice(0, 4)) === year,
  ).length;
}

// 冲突检查：书 L170-182（find_allergy_matches），drugClass 相等即入队
// 程序只做"疑似冲突"初筛（判据就是书 chapter3.md:177 的字段相等），命中后送处理队列；
// 是否提醒、是否转交审核由后续领域规则决定（书 chapter3.md:182 一带）——
// 把"发现可疑"与"裁决处理"分开，检查本身才敢写得宽松激进（宁可多报、不可漏报）。
function findAllergyMatches(
  profile: HealthProfile,
): Array<{ medication: Medication; allergy: Allergy }> {
  const matches: Array<{ medication: Medication; allergy: Allergy }> = [];
  for (const medication of profile.currentMedications) {
    for (const allergy of profile.allergies) {
      if (medication.drugClass === allergy.drugClass) {
        matches.push({ medication, allergy });
      }
    }
  }
  return matches;
}

// 约束检查：书 L184-199（passport_alerts），出发时护照剩余有效期 < requiredDays 则告警
// requiredDays 作参数传入（书 chapter3.md:184）：同一条规则可配不同阈值复用，也便于测试不同天数下的行为。
function daysBetween(fromIso: string, toIso: string): number {
  // "YYYY-MM-DD" 会被 Date.parse 当作 UTC 零点，差值恰为整天数，无时区/夏令时干扰
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

function passportAlerts(
  state: UserState,
  requiredDays: number,
): Array<{ destination: string; days: number }> {
  const alerts: Array<{ destination: string; days: number }> = [];
  // 防御：没有护照就没有可比对的到期日，返回空告警而不是抛错——约束检查要对"信息不全"稳健。
  if (!state.passport) return alerts;
  for (const trip of state.trips) {
    // 国内行程不涉及入境证件要求，直接跳过（书 chapter3.md:190 的过滤口径）。
    if (!trip.isInternational) continue;
    // 书 L191：days = (expiry_date - departure_date).days
    // 直接相减，负数自然表达"出发那天已过期"（Paris 的 -112）；
    // 判据 days < requiredDays（书 chapter3.md:192）让过期行程仍留在告警列表里，而不是被当成异常剔除。
    const days = daysBetween(trip.departureDate, state.passport.expiryDate);
    if (days < requiredDays) alerts.push({ destination: trip.destination, days });
  }
  return alerts;
}

// ---------- 输出辅助 ----------
// fmtAlerts/expect 是最小测试设施：expect 返回 0/1 供 failures 累加，"断言失败 → 非零退出"就是运行门——
// 机制理解错了（口径抄错、判据写反）当场暴露，而不是靠肉眼扫输出。
function fmtAlerts(alerts: Array<{ destination: string; days: number }>): string {
  return "[" + alerts.map((a) => `(${a.destination}, ${a.days})`).join(", ") + "]";
}

function expect(label: string, ok: boolean): number {
  console.log(`   ${ok ? "✓" : "✗"} ${label}`);
  return ok ? 0 : 1;
}

// deepEqual 支撑书 chapter3.md:124 的"可测试"：两次折叠结果做结构化深比较而不是比打印字符串——
// 键顺序无关、嵌套可比，断言才真正检验"同一日志 → 同一状态"这一性质本身。
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

// Pi 对照：Pi 没有记忆状态层——pi/packages/coding-agent/src/core/resource-loader.ts:214-233（loadContextFileFromDir）
// 与 :269-303（loadProjectContextFiles）只把 AGENTS.md/CLAUDE.md 等上下文文件按祖先目录顺序整读注入系统提示：
// 没有事实日志、没有折叠、没有类型化状态、没有纯函数计算。共同点是"注入给模型的上下文都来自确定性读取"，
// 差异是 Pi 注入文件原文，UaC 注入日志派生状态的计算结果。
// ---------- 默认场景：全自动跑完 ----------
function main(): void {
  console.log("=== 03-executable-memory：User as Code（chapter3.md L120-199）===\n");

  console.log("[1] 事实日志 factLog（append-only，8 条内置；书 L126 第一阶段：先追加日志）");
  // 逐条打印 source 与 at，强调"日志条目自带证据"：03-memory 里 UPDATE 覆盖后旧值只剩 history，
  // 这里的日志则让每条事实连同来源、时间永久在场（书 chapter3.md:126"日志保留事实的来源和变化过程"）。
  for (const f of BASE_LOG) {
    console.log(
      `   #${f.seq} ${f.type.padEnd(17)} ${JSON.stringify(f.payload)}  source=${f.source}  at=${f.at}`,
    );
  }

  console.log("\n[2] checkpoint(log) 按序折叠 → 类型化状态（书 L126 第二阶段：定期生成检查点）");
  // 真实系统会按事件数/时间间隔定期折叠并持久化检查点；demo 数据小，每次现算即可——机制相同，省掉持久化。
  const cp = checkpoint(BASE_LOG);
  const pass = cp.state.passport;
  console.log(`   passport: ${pass ? `${pass.number} (${pass.country}) 有效期至 ${pass.expiryDate}` : "无"}`);
  console.log(`   trips(${cp.state.trips.length}): ${cp.state.trips.map((t) => `${t.destination}(${t.departureDate}, ${t.isInternational ? "国际" : "国内"})`).join("  ")}`);
  console.log(`   health: 用药 ${cp.profile.currentMedications.length} 种 / 过敏 ${cp.profile.allergies.length} 项`);
  // UserState JSON 只呈现"当前值"：历史演变不在状态里、只在日志里——状态与日志的分工（书 chapter3.md:126）。
  console.log(`   UserState JSON: ${JSON.stringify(cp.state)}`);

  console.log("\n[3] 聚合统计 countInternationalTrips(state, 2025)（书 L160-168）");
  // 年份 2025 作为参数而非写死在函数里：问题变化（问 2026 年）不用改代码——参数化是纯函数可复用的前提。
  const count = countInternationalTrips(cp.state, 2025);
  console.log(`   2025 年国际行程数 = ${count}（书 L167：count == 2）`);

  console.log("\n[4] 冲突检查 findAllergyMatches(profile)（书 L170-182）");
  // 判定只看 drugClass 字段相等，不看病名/过敏名字面相似：Amoxicillin×Penicillin 恰好同属 penicillin 而命中，
  // Simvastatin（statin）与 Sulfamethoxazole（sulfonamide）和谁都不同类、正确落选——3/4 组合不入队正是预期。
  // 现实中的最终裁决要交给领域规则与人工核对，这里只演示"初筛"这一步（书 chapter3.md:177-182）。
  const matches = findAllergyMatches(cp.profile);
  for (const m of matches) {
    console.log(
      `   命中 → (用药 ${m.medication.name} [${m.medication.drugClass}] × 过敏 ${m.allergy.name} [${m.allergy.drugClass}]) → 送入处理队列（书 L182）`,
    );
  }
  if (matches.length === 0) console.log("   无命中");

  console.log("\n[5] 约束检查 passportAlerts(state, 180)（书 L184-199）");
  // 180 天是常见的入境证件经验阈值：数值只是参数，机制重点是"约束检查随状态更新自动运行、可重复执行"。
  const alerts = passportAlerts(cp.state, 180);
  console.log(`   alerts = ${fmtAlerts(alerts)}`);
  console.log("   解读：东京出发时护照只剩 34 天有效期；巴黎出发那天护照已过期（书 L199）");

  // [6] 与 03-memory 的 UPDATE 覆盖形成对照：换发护照不修改任何已有记录，只追加一条 passport_renewed，
  // 重折叠 + 重跑纯函数即得新答案；旧护照数据仍在日志里可回查（书 chapter3.md:199"换发护照后用新日期重新计算"）。
  console.log("\n[6] 追加 passport_renewed → 重新 checkpoint → 用新日期重新计算（书 L199）");
  const renewed = fact(
    9,
    "passport_renewed",
    { number: "AB1234567", country: "US", expiryDate: "2026-05-01" },
    "对话轮次 15",
    "2025-01-02T16:20:00Z",
  );
  // 展开旧数组再追加 = append-only 的最小实现：BASE_LOG 本体不被改动，"同一组事实"随时可以回到 8 条的基线重算。
  const renewedLog: Fact[] = [...BASE_LOG, renewed];
  console.log(
    `   追加 #${renewed.seq} ${renewed.type} ${JSON.stringify(renewed.payload)} source=${renewed.source} at=${renewed.at}`,
  );
  const cp2 = checkpoint(renewedLog);
  // 同一组行程、同一个函数、只换护照数据：alerts 从 2 项变 0 项——"状态被日志派生、计算是纯函数"带来的可重算性。
  const alerts2 = passportAlerts(cp2.state, 180);
  console.log(`   新有效期 ${cp2.state.passport?.expiryDate} → alerts = ${fmtAlerts(alerts2)}`);
  for (const t of cp2.state.trips) {
    if (t.isInternational && cp2.state.passport) {
      const days = daysBetween(t.departureDate, cp2.state.passport.expiryDate);
      console.log(`   重算：${t.destination} 出发时护照剩 ${days} 天（≥180 → 通过）`);
    }
  }

  // [7] 可复现性的直接检验：折叠过程无随机、无时钟、无环境依赖，同一日志折叠两次必然全等（书 chapter3.md:124）。
  // 读者可自行实验：往日志里插一条事实或调换顺序，观察哪些输出变化——覆盖类（passport）与追加类（trips）行为不同。
  console.log("\n[7] 可复现性：同一日志两次 checkpoint，深比较断言一致（书 L124）");
  const eqBase = deepEqual(checkpoint(BASE_LOG), checkpoint(BASE_LOG));
  const eqRenewed = deepEqual(checkpoint(renewedLog), checkpoint(renewedLog));
  console.log(`   基线日志（8 条）两次 checkpoint 一致：${eqBase ? "✓" : "✗"}`);
  console.log(`   追加后日志（9 条）两次 checkpoint 一致：${eqRenewed ? "✓" : "✗"}`);

  // 断言数值全部对齐书例预设（count==2、恰好一对冲突、alerts=[(Tokyo,34),(Paris,-112)]）：教学演示也按工程标准验收，
  // 任何断言失败都会以退出码 1 结束——这也是构建流程把"exit 0"当通过标准的意义。
  console.log("\n=== 断言（对齐规格 observable）===");
  let failures = 0;
  failures += expect("countInternationalTrips(state, 2025) == 2", count === 2);
  const presetOk =
    matches.length === 1 &&
    matches[0].medication.name === "Amoxicillin" &&
    matches[0].allergy.name === "Penicillin" &&
    matches[0].medication.drugClass === matches[0].allergy.drugClass;
  failures += expect("冲突队列含且仅含预设同类 drugClass 配对 (Amoxicillin × Penicillin)", presetOk);
  failures += expect(
    "alerts == [(Tokyo, 34), (Paris, -112)]",
    deepEqual(alerts, [
      { destination: "Tokyo", days: 34 },
      { destination: "Paris", days: -112 },
    ]),
  );
  failures += expect("护照换发后 alerts 清空（两项均 ≥180 天）", alerts2.length === 0);
  failures += expect("同一日志两次 checkpoint 深比较相等（基线 + 追加后）", eqBase && eqRenewed);

  // failures 累加全部断言结果、一次性报告：遇错即停会让读者看不到其余检查项的状态。
  if (failures > 0) {
    console.log(`\n${failures} 项断言未通过`);
    process.exit(1);
  }
  console.log("\ndemo 完成");
}

main();
