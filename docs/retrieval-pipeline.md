# 从一次查询追踪召回结果

> **Status · Current**

## 第一步，确定调用入口

- 显式搜索由 `memory_engine` 的 `search` 动作或 `memory_engine_search` 发起。[应用服务](../lib/application/search-memory.js)使用可信插件配置。请求正文不能指定模型、服务地址或策略。
- [AutoRecall](../auto-recall.js) 在提示构建阶段受触发条件、预算和取消信号约束。它使用生产检索入口，但不继承显式策略覆盖。跳过触发与检索后零命中要分开统计。
- [离线入口](../lib/benchmark/rerank/offline-hybrid-search.js)接受实验 Profile。评估一次候选排序时固定查询、时钟、候选集合和标签，另测端到端路径。

## 第二步，定位结果在哪个阶段变化

| 现象 | 检查位置 | 要核对的证据 |
|---|---|---|
| 已知分块没有进入候选 | [收集](../lib/recall/hybrid/collect-candidates.js) | 后端、各通道候选数、归档过滤、词法阈值、超时或取消 |
| 候选存在但名次低 | [融合](../lib/recall/hybrid/fusion.js) 与 [自适应排序](../lib/recall/hybrid/adaptive-fusion.js) | 通道原序、分值范围、同分处理、置信度和时间加权 |
| 本地顺序和最终顺序不同 | [流水线](../lib/recall/hybrid/pipeline.js) 与 [策略契约](explicit-search-strategy.md) | 请求深度、策略判定、Canonical 核验、重排执行状态 |
| 检索命中却没有注入或展示 | [检索与回答约束](retrieval-answering-policy.md) | 触发、披露权限、证据有效性、投影和预算。不能用未核验原文兜底 |

## 第三步，解释一个 Top-3 请求

假设显式策略为 Balanced，LanceDB 与 FTS 均有合格候选，其他适用条件满足。第一名与第四名分差为 0.20 时可进入重排判定，恰好为 0.35 时跳过。缺少提供商或凭据时使用本地融合。判断实际调用看 `debug.explicit_search_rerank.rerank.status`，单看 `debug.explicit_ranking.decision` 无法证明请求已发送。

FTS 在截断前排除归档项。优化路径要求兼容的独占只读 WAL 连接和表结构，已有事务或共享连接可走快照路径。诊断慢请求时同时记录归档比例、候选规模、并发、WAL 增长与远程等待。参阅[分场景性能基线](performance-baseline.md)。
