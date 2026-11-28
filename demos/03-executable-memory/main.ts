// 03-executable-memory —— User as Code：事实日志 → 类型化状态检查点 → 三个纯函数
// 对应《ai-agent-book》chapter3.md §进阶知识表示形态：可执行代码（L120-199）。
// 全确定性 demo：无 LLM、零依赖、内置事实日志；node main.ts 直接运行。

// ---------- 类型定义（对应书 L130-158 的 Python dataclass） ----------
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
interface HealthProfile {
  currentMedications: Medication[];
  allergies: Allergy[];
}
interface Checkpoint {
  state: UserState;
  profile: HealthProfile;
}

// ---------- ① 事实日志 factLog（书 L126 第一阶段：先追加日志） ----------
type FactType =
  | "passport_set"
  | "passport_renewed"
  | "trip_added"
  | "medication_added"
  | "allergy_added";
interface Fact {
  seq: number;
  type: FactType;
  payload: object;
  source: string; // 书 L126：日志保留事实的来源
  at: string; // 以及变化过程（时间）
}

function fact(seq: number, type: FactType, payload: object, source: string, at: string): Fact {
  return { seq, type, payload, source, at };
}

// 内置 8 条。内容复刻书例：护照 AB1234567/US/2025-02-18、Tokyo 2025-01-15（国际）、
// Paris 2025-06-10（国际）；#4 Chicago 国内行程为规格"8 条"要求下的补充数据，
// 用于展示聚合/约束的 isInternational 过滤，不影响书例任何数值；
// 用药×过敏共 4 个组合，其中恰好 1 对 drugClass 相同（Amoxicillin × Penicillin）。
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
function checkpoint(log: Fact[]): Checkpoint {
  const state: UserState = { passport: null, trips: [] };
  const profile: HealthProfile = { currentMedications: [], allergies: [] };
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
function countInternationalTrips(state: UserState, year: number): number {
  return state.trips.filter(
    (t) => t.isInternational && Number(t.departureDate.slice(0, 4)) === year,
  ).length;
}

// 冲突检查：书 L170-182（find_allergy_matches），drugClass 相等即入队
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
function daysBetween(fromIso: string, toIso: string): number {
  // "YYYY-MM-DD" 会被 Date.parse 当作 UTC 零点，差值恰为整天数，无时区/夏令时干扰
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

function passportAlerts(
  state: UserState,
  requiredDays: number,
): Array<{ destination: string; days: number }> {
  const alerts: Array<{ destination: string; days: number }> = [];
  if (!state.passport) return alerts;
  for (const trip of state.trips) {
    if (!trip.isInternational) continue;
    // 书 L191：days = (expiry_date - departure_date).days
    const days = daysBetween(trip.departureDate, state.passport.expiryDate);
    if (days < requiredDays) alerts.push({ destination: trip.destination, days });
  }
  return alerts;
}

// ---------- 输出辅助 ----------
function fmtAlerts(alerts: Array<{ destination: string; days: number }>): string {
  return "[" + alerts.map((a) => `(${a.destination}, ${a.days})`).join(", ") + "]";
}

function expect(label: string, ok: boolean): number {
  console.log(`   ${ok ? "✓" : "✗"} ${label}`);
  return ok ? 0 : 1;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

// ---------- 默认场景：全自动跑完 ----------
function main(): void {
  console.log("=== 03-executable-memory：User as Code（chapter3.md L120-199）===\n");

  console.log("[1] 事实日志 factLog（append-only，8 条内置；书 L126 第一阶段：先追加日志）");
  for (const f of BASE_LOG) {
    console.log(
      `   #${f.seq} ${f.type.padEnd(17)} ${JSON.stringify(f.payload)}  source=${f.source}  at=${f.at}`,
    );
  }

  console.log("\n[2] checkpoint(log) 按序折叠 → 类型化状态（书 L126 第二阶段：定期生成检查点）");
  const cp = checkpoint(BASE_LOG);
  const pass = cp.state.passport;
  console.log(`   passport: ${pass ? `${pass.number} (${pass.country}) 有效期至 ${pass.expiryDate}` : "无"}`);
  console.log(`   trips(${cp.state.trips.length}): ${cp.state.trips.map((t) => `${t.destination}(${t.departureDate}, ${t.isInternational ? "国际" : "国内"})`).join("  ")}`);
  console.log(`   health: 用药 ${cp.profile.currentMedications.length} 种 / 过敏 ${cp.profile.allergies.length} 项`);
  console.log(`   UserState JSON: ${JSON.stringify(cp.state)}`);

  console.log("\n[3] 聚合统计 countInternationalTrips(state, 2025)（书 L160-168）");
  const count = countInternationalTrips(cp.state, 2025);
  console.log(`   2025 年国际行程数 = ${count}（书 L167：count == 2）`);

  console.log("\n[4] 冲突检查 findAllergyMatches(profile)（书 L170-182）");
  const matches = findAllergyMatches(cp.profile);
  for (const m of matches) {
    console.log(
      `   命中 → (用药 ${m.medication.name} [${m.medication.drugClass}] × 过敏 ${m.allergy.name} [${m.allergy.drugClass}]) → 送入处理队列（书 L182）`,
    );
  }
  if (matches.length === 0) console.log("   无命中");

  console.log("\n[5] 约束检查 passportAlerts(state, 180)（书 L184-199）");
  const alerts = passportAlerts(cp.state, 180);
  console.log(`   alerts = ${fmtAlerts(alerts)}`);
  console.log("   解读：东京出发时护照只剩 34 天有效期；巴黎出发那天护照已过期（书 L199）");

  console.log("\n[6] 追加 passport_renewed → 重新 checkpoint → 用新日期重新计算（书 L199）");
  const renewed = fact(
    9,
    "passport_renewed",
    { number: "AB1234567", country: "US", expiryDate: "2026-05-01" },
    "对话轮次 15",
    "2025-01-02T16:20:00Z",
  );
  const renewedLog: Fact[] = [...BASE_LOG, renewed];
  console.log(
    `   追加 #${renewed.seq} ${renewed.type} ${JSON.stringify(renewed.payload)} source=${renewed.source} at=${renewed.at}`,
  );
  const cp2 = checkpoint(renewedLog);
  const alerts2 = passportAlerts(cp2.state, 180);
  console.log(`   新有效期 ${cp2.state.passport?.expiryDate} → alerts = ${fmtAlerts(alerts2)}`);
  for (const t of cp2.state.trips) {
    if (t.isInternational && cp2.state.passport) {
      const days = daysBetween(t.departureDate, cp2.state.passport.expiryDate);
      console.log(`   重算：${t.destination} 出发时护照剩 ${days} 天（≥180 → 通过）`);
    }
  }

  console.log("\n[7] 可复现性：同一日志两次 checkpoint，深比较断言一致（书 L124）");
  const eqBase = deepEqual(checkpoint(BASE_LOG), checkpoint(BASE_LOG));
  const eqRenewed = deepEqual(checkpoint(renewedLog), checkpoint(renewedLog));
  console.log(`   基线日志（8 条）两次 checkpoint 一致：${eqBase ? "✓" : "✗"}`);
  console.log(`   追加后日志（9 条）两次 checkpoint 一致：${eqRenewed ? "✓" : "✗"}`);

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

  if (failures > 0) {
    console.log(`\n${failures} 项断言未通过`);
    process.exit(1);
  }
  console.log("\ndemo 完成");
}

main();
