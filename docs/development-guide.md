# 从干净检出开始开发

> **Status · Runbook**

在 Linux 或 WSL 的独立检出目录操作。使用完整 Git 历史，部分历史修复测试会核验祖先关系。确认当前目录与宿主实际加载的插件目录不同。运行库、密钥和个人工作区不参与安装。

## 准备环境

下列命令在仓库根目录执行。4G 使用 Node 24.19.0，模块 ABI 为 137。切换 Node 后重新安装原生依赖。下列重建命令专用于[已验证的 Linux 工具链](deployment-guide.md)，需要 Node 24.8.0 编译头文件，运行时保持 24.19.0。先审查锁文件和依赖安装脚本，使用可丢弃的开发环境。

```bash
git status --short
git rev-parse HEAD
node -p 'process.version + " ABI " + process.versions.modules'
npm ci --ignore-scripts
npm run rebuild:sqlite:node24
npm run check:native
npm run check:release
```

`npm ci` 会重建当前检出的 node_modules。SQLite 预检应能打开内存库并执行查询。预检成功仍需做[压力和原生依赖验证](deployment-guide.md)。遇到 ABI 不匹配或进程崩溃先看[排障指南](troubleshooting.md)。

## 第一次改动

1. 用[架构图](architecture.md)定位应用服务和对应测试。修改排序时先确认走的是显式搜索、AutoRecall 还是离线评估。
2. 在独立 shell 中使用临时 HOME 和 TMPDIR，清除指向真实工作区、凭据和提供商的环境变量。对使用固定路径、外部资源或历史材料的测试先审查前置条件。仅改 HOME 无法隔离绝对路径。
3. 运行[最小回归](testing-guide.md)，改动后在相同环境复跑。需要真实 API 时先确认查询与正文的发送权限并设预算。
4. 对照[贡献指南](../CONTRIBUTING.md)提交实现、测试和契约。源码修改不会自动替换已安装副本。

## 选择证据

| 工作 | 首选材料 |
|---|---|
| 了解默认行为 | [当前状态](current-state.md)、[配置](configuration.md)、对应测试 |
| 调整排名或通道 | [检索流程](retrieval-pipeline.md)、[性能基线](performance-baseline.md) |
| 发布候选 | [部署检查表](deployment-guide.md)、[运行同步约束](runtime-sync.md) |
| 追溯原因 | [变更记录](../CHANGELOG.md)、[开发日志](devlog.md)、[ADR](adr/) |
