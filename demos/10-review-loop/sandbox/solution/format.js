// proposer 第一版：formatDate(时间戳) -> YYYY-MM-DD（UTC；空值返回 ""；支持千分位字符串）
// 含确定性注入 bug：月份未补零，应由审核循环发现并修复
export function formatDate(value) {
  if (value === null || value === undefined || value === "") return "";
  const raw = String(value).split(",").join("");
  const ts = Number(raw);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0"); // FIXED: 月份补零
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
