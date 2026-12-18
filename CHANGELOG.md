# 变更记录

> **Status · Historical**

以下按合并批次记录兼容性影响。包版本无法区分同版本的多次构建，核验时同时记录 Git 提交和运行包摘要。

## 未发布 · 构建与回归

- 增加 Node 24 原生绑定的[受控重建与发布检查](docs/deployment-guide.md)，恢复六份 Checkpoint CLI 输出 Schema，依赖版本与锁文件不变。
- 更新摘要证据、授权与分批维护、索引状态、时区和工作区入口测试。运行策略和全局维护授权条件保持不变。

## 2026-12-17 · Phase 4G

[PR #4](https://github.com/lionsol/memory-engine/pull/4) 合入 `c7020eb`，文件树与 `a2d92ae` 一致。

- 显式 Top-3 可选 Fast、Balanced、Accurate。省略策略时沿用 Legacy，保留已有重排配置。切换提供商前核对正文外发、费用与超时。
- 优化 SQLite 候选读取和 FTS 归档排除，保留共享读连接的兼容路径。此批次没有引入数据库迁移或依赖变更。
- [性能、质量与遗留测试](docs/performance-baseline.md) 分开报告默认兼容性、可选模式和真实 API 样本。

## Phase 3G

[PR #3](https://github.com/lionsol/memory-engine/pull/3) 合入 `0530dab`。拆分工具适配和应用服务，分离生产与离线入口，移除四个内部转发文件。扩展代码请使用[现行模块入口](docs/architecture.md)，内部旧路径不再保留。
