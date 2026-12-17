# Phase 3G · 架构收尾与验收

## 当前源码结构

```mermaid
flowchart TD
  Tools["OpenClaw 工具与 CLI"] --> App["应用服务"]
  Hook["AutoRecall"] --> Search["生产 Hybrid Search"]
  App --> Search
  Benchmark["离线评估"] --> Offline["离线 Hybrid Search"]
  Search --> Pipeline["共享检索流水线"]
  Offline --> Pipeline
  Pipeline --> Readers["隔离的 Core 和 Engine 读取"]
```

| 边界 | 当前实现 |
| --- | --- |
| 工具和 CLI | `lib/tools/memory-engine-actions.js` 提供原有的三个执行器工厂。注册层处理 Owner 授权和可信上下文，工具适配层转换内部结果。 |
| Add | `lib/application/add/add-memory.js` 管理同条目队列和阶段顺序。来源绑定、Engine 元数据、LanceDB 向量、创建事件和输出汇总由独立模块负责。 |
| Search 和 Get | Search 应用服务编排检索和 Recall Hint，工具层执行字段白名单和长度限制。Get 通过隔离的读接口解析 Canonical 内容，并在授权后查验派生证据。 |
| Hybrid Search | `lib/recall/hybrid-search.js` 选择生产结果策略。`lib/benchmark/rerank/offline-hybrid-search.js` 接收显式离线 Profile。两者共享数据库作用域、候选收集和融合。 |
| Recent Canary | 生产 Canary 与离线审计共用纯指纹和字段投影。性能探针、Shadow Audit 和发布就绪审计由 benchmark、quality 和 ops 维护。 |
| Checkpoint 证据 | 派生标记与展示格式集中在 `derived-summary-markers.cjs`，归档读取集中在 `derived-summary-read.cjs`。发布和投影依赖这些共享模块，Search 结果投影只依赖纯标记。 |
| Runtime Authority | Dry-run、准备和生产装配共用 `broker-factory.js` 中的路径授权构造。各调用点继续使用原有的允许和拒绝规则。 |

工具入口为 196 行，Add 主编排为 88 行，生产 Hybrid Search 入口为 36 行，共享流水线主编排为 125 行。

## 依赖与兼容边界

- 架构库存按字面量模块依赖检查零例外。生产入口不可达离线 Profile、Recent 离线审计和性能探针，工具层没有直接 SQL，领域层没有数据库依赖。
- 通过精确导出清单锁定三个工具执行器工厂和四项生产 Hybrid Search 导出。
- 四个 3F 期间保留的内部转发路径已列入退役范围。仓库调用方使用迁移后的入口。全量候选测试在模块解析时拒绝这四个路径，验证移除转发后的可加载性。依赖检查继续识别这些名称，以防生产入口重新接入。
- 生产和离线入口各自持有进程内告警去重状态。旧回退审计在候选收集模块识别 Recent 和 KG 回退配置。

## 验收结果

| 隔离全量测试 | 总数 | 通过 | 失败 | 跳过 |
| --- | ---: | ---: | ---: | ---: |
| 3A 冻结历史日志 | 3,263 | 3,198 | 51 | 14 |
| 3A 同环境复跑 `0053446` | 3,270 | 3,206 | 50 | 14 |
| 3G 候选，基于 `5cf6e46` | 3,281 | 3,218 | 49 | 14 |

差分比较以同环境复跑为准。失败和跳过签名均无新增，取消数为零。3A 复跑中出现的 AutoRecall 共享预算取消失败在 3G 通过。直接与历史日志对比还会出现 LoCoMo 外部物料和工作树状态带来的签名差异，以及三项 UTC 下失败的本地日期测试。两项 LoCoMo 签名和三项时区签名均在 3A 同环境复跑中出现。三项日期测试在 `Asia/Shanghai` 下复验通过。

两轮全量使用 Node 24.19.0、四个分片、每分片并发度 2、UTC 和隔离的 HOME、TMPDIR。3G 首次全量暴露了回退审计路径和告警去重状态的回归，均已修复。该轮临时目录名中的 `candidate` 也触发了部署回调夹具的路径误判。正式复跑使用中性目录名，四项受影响的回调均通过。最终测试在模块加载时已屏蔽四个待退役路径。Arch 依赖图移除这四个节点后为零例外，四个节点均无入边。

专项回归 81 项通过、1 项既有跳过。静态检查覆盖 925 个文件，测试完整性覆盖 411 个文件且无无效项，Node 24 SQLite ABI 和 Git 差异格式检查均通过。源码与测试的候选快照摘要为 `c015b671fcf487ff2aab6ee02694144d37a2285c94e089b2b985131fcd8b29c7`，计算时排除了四个待退役文件。

本次验收覆盖源码、夹具行为和依赖图。参见 [Phase 3A 行为与依赖基线](phase3a-architecture-baseline.md)。
