// 入口：仓内约定 node main.ts 直接运行；实现本体在 distill.ts（规格指定文件名）。
//
// distill.ts 的机制地图（书 §将经验沉淀为知识，chapter9.md L84 / L88 / L90 / L94-100 / L104）：
//   [1] 冻结工具版本并保存原始轨迹 → [2] 单次运行分析（五要素）→ [3] 支持/反驳对照表（改写规则形状）
//   → [4] 六字段条目初稿 v1/v2 → [5] held-out 回放对比 v1 vs v2 → [6] 转正为正式经验文档 → [7] 自查。
// 本文件只做转发：`import "./distill.ts"` 顶层即执行全部流程（纯本地确定性，无网络无 LLM），
// 保证 `node main.ts` 与 README 的运行约定一致；全部机制注释与出处见 distill.ts。
import "./distill.ts";
