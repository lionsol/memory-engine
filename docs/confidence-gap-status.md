# Confidence 缺口统计

Nightly Maintenance 的 `result.status` 与 Daily Stats 的 `storage.*` 共同输出 `confidence_gap_*` 字段，只观察当前 Core 中缺 confidence、且路径属于 smart-add 或 episode 生命周期的 chunk。历史孤儿和生命周期外记录继续使用原有独立计数。

`confidence_gap_lifecycle_total` 等于各原因计数之和，也应等于 `chunks_missing_confidence_lifecycle`。每个 chunk 只计入一个原因。计数不改变原始缺口总数，不授予归档或修复资格。

| 字段后缀 | 含义 |
| --- | --- |
| episode_noncanonical_path | 非标准日期 episode 路径，包括备份 |
| episode_empty / incomplete / timeout | 空白日、数据不完整或超时占位 |
| episode_no_published_projection | 没有可验证的已发布投影 |
| episode_source_projection_mismatch | 当前源文件与已发布投影全文不一致 |
| episode_header_only | 源文精确匹配，但行范围没有完整摘要条目 |
| episode_partial_chunk | 可以在已发布投影行范围内匹配的 Core 切片 |
| episode_summary_pending_review | 覆盖完整摘要条目，仍需修复器检查向量、身份、时间及长度 |
| smart_add_mixed_source | 原文精确匹配，覆盖多个不同来源或类别的条目 |
| smart_add_pending_review | 其他 smart-add 缺口 |
| source_unavailable / source_chunk_mismatch | 源文不可读，或 Core 内容无法与源文对应 |
| evidence_error / details_unavailable | 投影校验失败，或缺少行范围等检查信息 |

配置中的 memoryDir、episodesDir 决定原文与投影目录。读取按路径和日期缓存，输出只含原因计数。此步骤不修改 Core、Engine、Lance、原文或投影，不调用模型。损坏证据继续显式计入 evidence_error，不能当作正常无投影。
