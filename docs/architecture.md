# 开发架构与模块边界

> **Status · Current**

从要修改的行为选择入口。下图表示调用方向，各模块的静态依赖由[架构测试](../test/architecture/boundaries.test.js)检查。

```mermaid
flowchart TD
  T[工具注册与执行器] --> A[应用服务]
  A --> M[Add 写入编排]
  A --> P[生产 Hybrid Search]
  H[AutoRecall] --> P
  B[离线评测] --> O[离线 Hybrid Search]
  O --> S[共享候选与融合]
  P --> S
  S --> R[隔离读取作用域]
  R --> C[Core]
  R --> E[Engine]
  S --> V[LanceDB 向量通道]
```

| 修改目标 | 入口 | 边界 |
|---|---|---|
| 鉴权、工具参数、响应投影 | [注册](../lib/tools/register-memory-engine-tools.js) 与 [执行器](../lib/tools/memory-engine-actions.js) | 可信上下文由宿主注入。工具层不直接写 SQL |
| 同一条目的重复写入 | [Add](../lib/application/add/add-memory.js) | 编排队列和阶段，分别核验来源、元数据、向量与创建事件 |
| 显式查询和按 ID 读取 | [Search](../lib/application/search-memory.js) 与 [Get](../lib/application/get-memory.js) | 召回、授权、Canonical 核验、字段裁剪分别检查 |
| 候选与排序 | [生产入口](../lib/recall/hybrid-search.js)、[离线入口](../lib/benchmark/rerank/offline-hybrid-search.js) | 两者依赖[共享流水线](../lib/recall/hybrid/pipeline.js)。生产不得导入离线 Profile、性能探针或影子审计 |
| 数据访问 | [隔离会话](../lib/db/isolated-dbs.js) 与 [查询作用域](../lib/recall/hybrid/db-access.js) | 领域规则不依赖数据库。把连接生命周期、SQL 和适配器留在存储边界 |

## 谁拥有哪份数据

Core 提供可核验的索引分块，Engine 维护置信度、生命周期与事件，LanceDB 保存检索向量。向量命中只产生候选。最终展示仍需解析来源和权限。候选读取与最终核验不保证处在同一事务，遇到过期身份需要拒绝或跳过相应结果。

Add 的多阶段写入可能只完成一部分。正文覆盖不足时保留待处理状态，重复提交可以补做索引和缺失的创建事件。回填遇到无法判定保护状态的分块应暂缓并计入 `protection_pending`，避免默认写成未保护。归档前另行核对稳定身份和批量上限。

## 内部结果如何传到工具

[ActionResult](../lib/contracts/results.js) 用 `status` 分支。成功读 `data`，`partial` 和 `pending` 同时保留数据与包含 code、stage、retryable 的 issues。失败携带 [MemoryEngineError](../lib/contracts/errors.js)，取消携带 stage。重试前先判断阶段是否已产生副作用。

工具适配器保留既有对外格式。变更错误码、取消时机或部分成功语义时，同时更新[兼容性测试](../test/architecture/action-results.test.js)。[3G 验收](phase3g-architecture-closure.md)记录当时的文件规模与静态依赖例外，无法覆盖运行时拼接的动态导入。
