# 检索配置速查

> **Status · Current**

在宿主的 `plugins.entries["memory-engine"].config` 内设置以下字段。表中默认值来自[插件清单](../openclaw.plugin.json)和[策略契约](explicit-search-strategy.md)。已有安装可能保留覆盖值。先核对有效配置，避免用示例覆盖整个配置对象。

| 字段 | 省略时 | 影响 |
|---|---|---|
| `explicitSearchStrategy` | `legacy` | 可选 `fast`、`balanced`、`accurate`，仅改变受支持的显式 Top-3 |
| `explicitSearchRerankProvider.enabled` | false | 允许配置的远程重排。Legacy 已开启时仍可调用旧模型 |
| `explicitSearchRerankControl.enabled` | false | 控制实验，与远程提供商互斥 |
| `autoRecall.enabled` | false | 提示构建前的自动注入开关 |
| `autoRecall.topK` | 3 | 整数 1–50。实际注入还受策略和预算限制 |
| `autoRecall.timeoutMs` | 8000 | 自动召回的毫秒预算，独立于远程重排截止时间 |
| `kgFailClosedMode`、`recentFailClosedMode` | `legacy_fallback` | 分别控制 KG 和 Recent 的失败处理，见[发布状态](hybrid-fail-closed-rollout-status.md) |

## 选择模式

- **维持现状**。保留策略和两个重排开关的原值。显式改成 Legacy 并不会关闭已启用的旧提供商。
- **试验本地排序**。将下方片段合入隔离环境。Fast 不增加远程重排，向量生成仍可能访问外部服务。
- **比较远程模式**。先确认数据发送权限、密钥来源和预算。Balanced 按分差筛选，Accurate 不做该筛选。两者的 8B 模型和旧提供商的 0.6B 成本不同。候选正文可能发往硅基流动，勿在仓库或日志写入密钥。

```json
{
  "explicitSearchStrategy": "fast",
  "explicitSearchRerankProvider": { "enabled": false },
  "explicitSearchRerankControl": { "enabled": false }
}
```

验证时对同一查询分别试 Top-3 和其他深度，记录策略判定、重排状态和候选数，再检查 AutoRecall 配置未变。恢复时还原原始字段的存在性和值。完整模型、截断与回退条件见[策略契约](explicit-search-strategy.md)。
