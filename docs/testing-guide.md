# 测试与差分验收

> **Status · Runbook**

使用[独立开发环境](development-guide.md)，在仓库根目录执行。以下为 Bash 命令。先检查 Node 版本和依赖，再按影响面选择测试组。

## 日常检查

```bash
npm run check:native
npm run check:release
npm run check
npm run test:integrity
node --test test/docs-index.test.js test/readme-current-architecture.test.js test/public-current-state-contract.test.js
node --test test/architecture/*.test.js
```

静态检查覆盖脚本选中的 JS 文件。测试完整性检查和文档链接测试不衡量业务覆盖率。架构测试核对依赖、对外导出、返回契约与差分工具。

## 按风险选测

```bash
node --test --test-concurrency=2 test/hybrid-adaptive-fusion.test.js test/memory-engine-actions-explicit-rerank.test.js test/hybrid-explicit-search-rerank-profile.test.js
node --test --test-concurrency=2 test/hybrid-fts-isolated.test.js test/hybrid-read-snapshots.test.js test/stable-memory-identity.test.js
node --test --test-concurrency=2 test/memory-engine-add*.test.js test/nightly-lifecycle-service.test.js test/checkpoint-runtime.test.js
```

- 改动共享流水线还要跑 `test/auto-recall*.test.js`。检查预算取消后没有新一批 Canonical 查询，显式配置没有流入自动召回。
- 写入测试关注部分正文、重复提交、保护待核对和事件幂等。Nightly 要覆盖超限整批拒绝、身份变化、失败回滚与 dry-run。
- 仅在具备完整材料和进程隔离的环境运行 `npm test`。测试可能依赖历史 Git 对象、冻结语料、运行路径与时区。缺失前置条件要单独标注。

## Checkpoint 测试边界

- 独立检出的入口测试核对[工作区转发模板](../templates/workspace/scripts/session-checkpoint.js)。当目录布局为 `plugins/memory-engine` 时，同时检查工作区内实际的 `scripts/session-checkpoint.js`。模板本身不会被自动安装。
- Legacy 摘要测试显式选择相应模式，并模拟索引完成和来源证据。默认派生摘要需另跑 `test/checkpoint-derived-*.test.cjs`。提供商请求均应使用模拟响应。不得为消除失败而放宽正文、身份、授权或范围检查。
- 全局孤立向量修复只在临时库中显式授权。断言应区分未获授权、扫描失败、部分失败、仍有积压和已完成。修复数为零不能证明成功。

## 怎样判定新回归

1. 对基点和候选使用相同 Node、原生绑定、时区、语料、并发度及分片数。保留完整 SHA、各分片退出码和未经裁剪的 Node spec 输出。
2. [compare-spec.mjs](../tools/architecture/compare-spec.mjs) 的 `collect` 读取每组分片日志。每份要包含 `head=<40位提交>`、分片编号和完整统计，具体格式见[解析测试](../test/architecture/compare-spec.test.js)。丢失分片、取消或进程崩溃时先补齐，不把残缺结果计为通过。
3. 对同环境的两组数据使用 `compare(collect(candidateLogs), collect(baseLogs))`。直接调用 CLI 会读取仓库内冻结的 Phase 3 基线，不会自动使用当前 main。检查用例减少、新失败、新跳过及消失的失败。失败签名相同仍需核对根因。
4. 记录首轮失败和隔离复跑，避免以一次串行通过掩盖并发问题。排名变更还需逐题比较命中和损失，见[4G 基线](performance-baseline.md)。

历史 4G 的定向 556 项与一次发布前 662 项覆盖范围不同，不能相加或当作全量通过。
