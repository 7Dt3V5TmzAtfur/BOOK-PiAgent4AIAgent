# 正式经验文档：price-query 超时策略

- 状态: 已转正（2026-11-28，held-out 6/6 通过）
- 适用场景: price-query 任务族：价格查询调用超时
- 推荐策略: 查询超时先重试原工具 A 一次；重试仍超时才改用备用工具 B
- 禁止做法: 首次超时立即换 B——retryable-timeout 类查询会拿到 B 的过期子集数据
- 例外: 重试一次仍超时（工具 A 永久不可用）→ 换 B；换用 B 后应核对数据新鲜度
- 来源: 轨迹 T1（支持）＋ 轨迹 T2（反驳）＋ held-out H1–H6 回放验证
- 最近验证时间: 2026-11-28（held-out 6 条回放：v2 6/6 对，v1 3/6 对）

## 入库依据（书 L104：四类材料共同决定一条经验是否进入正式知识库）

1. 反思草案：单次运行分析提出「先重试再换」假设（out/02-run-analyses.json）
2. 环境结果：T1/T2 轨迹成败由内置 ground truth 判定（out/01-trajectories.json）
3. 跨轨迹对照：支持 [T1] / 反驳 [T2] 界定适用条件（out/03-support-refute.json）
4. 新任务检验：held-out 6 条回放，v2 6/6 正确（out/05-heldout-replay.json）
## 验证对比
- v1（仅凭支持证据）: 正确率 3/6（50.0%），retryable-timeout 0/3（过早换 B 拿过期子集），平均 1.83 次调用/查询
- v2（纳入反驳证据）: 正确率 6/6（100.0%），代价是 permanent-timeout 各多 1 次重试调用，平均 2.17 次调用/查询
