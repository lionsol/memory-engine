# Phase 3A · 拆分前的行为与依赖基线

当前源码结构和收尾验收见 [Phase 3G 架构收尾与验收](phase3g-architecture-closure.md)。

状态为本地工程基线，不改变工具协议、检索策略、存储或部署。以下行号以 [合并提交 28b8c6d](https://github.com/lionsol/memory-engine/commit/28b8c6d2a2fbd3b390b56ac16920c7f6962c252f) 为准。

## 入口与职责批注

```mermaid
flowchart LR
  plugin[index.js] --> register[register-memory-engine-tools]
  register --> actions[memory-engine-actions]
  cli[memory-engine-cli-service] --> actions
  actions --> search[Search runner]
  actions --> get[Get runner]
  actions --> write[Add / Cite / Update / Lifecycle]
  hook[AutoRecall] --> hybrid[hybrid-search]
  search --> hybrid
  hybrid --> explicit[显式重排]
  hybrid --> offline[离线重排]
  hybrid --> projection[Canonical 投影]
  hybrid --> recent[Recent]
  recent --> canary[Canary Shadow]
  canary --> audit[Recent Shadow Audit]
  audit --> recent
```

图表示调用关系，注册层持有由插件注入的执行器。字面量模块依赖由 tools/architecture/dependencies.mjs 计算。28b8c6d 的根目录、lib、bin 共扫描 544 个 JS/CJS/MJS 文件。包含入口自身的可达文件数分别为插件 132、CLI 服务 100、Hybrid 45、Actions 86。

| 位置 | 保留行为 | 后续改动建议 |
|---|---|---|
| lib/tools/memory-engine-actions.js 256–348、1051–1083 | createMemoryEngineExecute 保留兼容路由、trusted policy、finally 释放。拒绝非法 Top K 和未授权 Cite 后不触碰存储 | 3B 先在边界转换错误。保留历史返回字段及 action 列表 |
| 349–888 | Add 先取 Core 快照，再按路径与指纹协调。来源追加或去重、同步、正文覆盖、Engine、Lance、创建事件按序执行 | 3E 保持共享协调队列的生命周期。核心业务判断独立测试，跨存储步骤不纳入同一个 SQLite 事务 |
| 889–1049 | Cite 只使用授权后的 ID。Update 先结算再修改。Archive 通过同一 Engine 事务记录事件 | 3C 先移出 Status、KG 和冲突检测，再拆 Archive、Update、Cite。Nightly 独有的批量及身份保护另有入口 |
| 1084–1445、1675–1693 | createMemoryEngineSearchExecute 与 action search 共用 runner，但显式 ID 及可信上下文投影不同 | 3D 抽离 runner，保留结果字段白名单、Hint 和观察事件边界 |
| 1446–1674、1694–1702 | createMemoryEngineGetExecute 读取 Canonical 与派生证据。owner 拒绝发生在注册层 | 3D 两层一起验证，工具参数不得自行伪造 owner 或来源授权 |
| lib/recall/hybrid-search.js 73–77、235–255、694–753 | 显式重排、离线 Profile、默认有界补位三条路径。第二批 Canonical 查询前后检查取消 | 3F 先迁移 Q4 semantic session 的 pool/ranked 两次调用及测试，再取消生产对 offline-rerank-profile 的依赖 |
| index.js 与 lib/services/memory-engine-cli-service.js | 插件传递 legacyMemoryId、记录事件失败返回 false，CLI 包装不同。CLI 仅映射 add/search/status | 3B 增加两入口差异用例，统一失败回执属行为变更，另行评审 |

## 现有契约和风险

| 边界 | 必须观察的结果 | 对应 test/ 用例族 |
|---|---|---|
| 输入、授权及投影 | 拒绝时零 I/O，Search 只暴露允许字段，Get 不绕过 owner | architecture/boundaries、memory-engine-tool-wrappers、memory-engine-cite |
| 持久化 | 原文失败时 canonical_written=false。原文成功时 pending/partial 仍可 success=true。正文不全不得写向量。补写事件不重复 | memory-engine-add-source-binding、memory-engine-add-reconcile、memory-engine-add-core-delta |
| 同步 | 失败可重试，未知保护状态暂缓，同范围强制修复续页，异范围不丢目标 | index-sync-runtime、index-sync-retry |
| 归档与数据库 | Core 只读，Engine 写入。Nightly 先验归档证据，超限整批拒绝，事件失败回滚 | nightly-lifecycle-service、checkpoint-archive-maintenance、l2-database-boundary-closure |
| 检索 | 匹配顺序、稳定 ID、显式重排及补位策略保持。取消后无追加调用、注入或强化 | hybrid-canonical-result、vector-core-metadata、hybrid-offline-rerank-profile、auto-recall-budget-cancellation |

不要把全部异常转换为普通错误消息。3B 应区分未找到、拒绝、取消、已写入待补偿和真正的失败。先在应用服务内部使用新类型，外部字段和 CLI 退出语义按既有契约转换。

## 依赖检查及例外清理顺序

执行 `node --test test/architecture/*.test.js`。依赖测试按边比较 test/architecture/exceptions.json，消除例外也需要在同一提交删除对应条目。禁止直接刷新清单掩盖新增依赖。

1. tools 不新增 SQL 或直接数据库导入。已有事件和稳定身份两条依赖，加上一个文件级 prepare 标记，随 3C–3E 消除。新增纯 domain 只依赖 domain、contracts，显式传入配置与时间。contracts 不导入实现。
2. application、recall、db 不反向引用 tools、services 或 benchmark。生产入口不能新引入 benchmark 或已识别的离线模块。现有离线重排与 Recent Shadow Audit 两条例外在 3F 消除。
3. 三组循环共 11 条有向边。Recent 的三个共享函数 canonicalizeRecentShadowCandidate、canonicalizeRecentShadowRawRow、fingerprintRecentShadowValue 宜先提取为纯投影模块，供 Canary 与 Audit 共同依赖。Checkpoint 的 derived-summary、derived-summary-locator、episode-projection 以及 runtime-authority 的 factory、dry-run 另列，避免扩大检索重构范围。

这是静态约定检查。识别相对路径的字面量 import、导出转发、require 和动态 import，不能证明计算路径、别名、依赖注入或字符串内模拟代码的真实运行行为。SQL 标记按文件计，不统计每条语句。对拆出的新模块应同步更新既有源码审计和行为测试。

## 差分验收

tools/architecture/phase3-baseline.json 固定 PR #2 的 8143c9b 四份 Node 24 spec 日志，文件树与 28b8c6d 相同。3,263 项中 3,198 通过、51 失败、14 跳过。未在合并提交重新运行全套。保留旧失败供比对，不将其视为通过。

在具备隔离 HOME、临时目录和独立测试数据的验证环境，保持原分片方式与并发度。每个日志首行单独写入 head=<完整提交 SHA>，其后保留命令行（含 --test-shard=N/4）及无颜色 spec 输出。汇总时运行：

```sh
node tools/architecture/compare-spec.mjs logs/shard-{1,2,3,4}.log
```

比较器按文件、用例名、异常类型与错误码保留重数。新增失败、新增跳过、总数下降、分片不全、取消、混合版本或不支持的格式均不通过。消失的失败要核实是否真正恢复或重命名。跳过项只能按 spec 展示名称比较。工具不检查完整堆栈、同名断言内容或测试被等量替换，仍需审阅测试差异和原始日志。只使用本地日志，不提交原始运行记录。
