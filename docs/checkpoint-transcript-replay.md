# Checkpoint 只读预演与历史补跑

2026-11-06：新增历史转录补跑入口，复用 derived 摘要、原文快照、引用和失败批次续跑。

## 日常运行

`session-checkpoint.js --dry-run` 现在在 flush 前返回。它只读现有采集来源并计算实际请求的分批计划，不执行 flush、Core 索引、Engine/Lance 写入、模型请求或 episode/fallback 写入。它不模拟一次尚未发生的 flush，也不承诺这些已采集来源覆盖全部历史会话。

日常实跑发现目标日 smart-add 缺失时，只有在以下检查通过后，才写 `status: empty` 并成功退出：

- flush 成功；
- Core/Engine 原始记录读取完成，目标日没有采集记录，也没有无法归日的原始记录；
- sessions 目录的普通、reset、deleted 转录均读取成功，目标日没有待处理记录；
- 来源在发布时未变化；已有有效摘要不会被空白标记覆盖。

empty 表示本次检查的来源没有当日可摘要内容，不推断当天没有对话。读取失败、非法 JSON、缺少消息时间戳或发现未处理转录，不作为 empty 成功。已有 incomplete/fallback 标记可以在上述检查通过后替换，旧文件由既有发布函数备份。

空白 episode 的 sourceAudit 仅包含读取数、命中数、消息数和排除原因计数，不展开文件名或哈希。完整采集清单保存在不可变原文快照中，用该 snapshot ID 调用 memory_engine_get，purpose=acceptance 时返回 source_audit；默认 recall 不返回全量清单。

## 从备份补跑

使用实际 cron wrapper；它加载安装目录的 `checkpoint-summary.env`，也支持 `MEMORY_ENGINE_CHECKPOINT_ENV_FILE` 指定配置文件。

```bash
/bin/bash /home/lionsol/.openclaw/extensions/memory-engine/bin/run-session-checkpoint-direct.sh \
  --target-date 2026-10-21 \
  --replay-transcripts /home/lionsol/.openclaw/backups/session-gap-2026-11 \
  --dry-run
```

确认预演结果后，去掉 `--dry-run` 才实际生成。源码工作树验证时，可用工作树中的 wrapper，并将 `MEMORY_ENGINE_CHECKPOINT_ENV_FILE` 指向安装目录现有 env 文件。

补跑要求显式日期和 derived 模式。它不调用当前会话 flush、Core 索引、Engine 对账或 Lance 修复；写入范围是原文快照、批次进度、摘要归档、projection、episode 及既有发布备份。数据库对账完成情况不作为该入口的成功声明。

### 采集范围

- 读取指定目录下 `.jsonl`、`.jsonl.reset.*`、`.jsonl.deleted.*`，排除 `.trajectory.*` 产物及其归档副本，忽略 Markdown 等其他文件。
- 依据消息原始 timestamp 和 Asia/Shanghai（或配置业务时区）选日，不按文件名或文件修改时间归日。时间戳缺失、非法 JSON 或文件读取失败会报错，不默认归到今天。
- 独立会话中全部 user 消息都有明确 `[cron:…]` 前缀时，记为 cron 会话并从摘要输入排除。普通用户谈论 cron 不会被排除。审计清单保留每个读取文件的哈希和排除原因。
- 用户会话中的 user、assistant、tool、toolResult 消息均纳入。完整工具输出会增加批次数；这与旧采集路径只保留部分工具摘要的口径不同。
- 快照保存每条选中消息的原始 JSONL 行（含非文本内容）、文件名、行号及文件哈希。模型收到的是文字内容；无文字块时使用 content 的 JSON 表示。
- 同一 session 的相同 JSONL 行去重，保留所有物理位置；不同 session 的相同文字不合并。
- 原文先保存，再调用模型。使用现有成功批次缓存；相同输入再跑只请求未成功批次。实际提示词长度及每批 512 个来源单元共同决定分批，不能只用原文字符数估算。

### 真实备份预演（2026-11-06）

读取 `/home/lionsol/.openclaw/backups/session-gap-2026-11` 中 23 个文件，其中 15 个带明确 cron 标记的会话排除。下表单位是消息记录，不等同于 Core chunk 或旧采集条目。所有预演均为模型请求 0、文件写入 0、数据库写入 0；备份文件哈希未变化。

| 目标日 | 消息记录 | 模型来源文本字符 | 批次 |
| --- | ---: | ---: | ---: |
| 2026-10-21 | 267 | 496116 | 4 |
| 2026-10-22 | 110 | 339949 | 3 |
| 2026-10-23 | 0 | 0 | 0 |
| 2026-10-24 | 53 | 155209 | 1 |
| 2026-10-25 | 33 | 38381 | 1 |
| 2026-10-27 | 58 | 267738 | 2 |
| 2026-10-28 | 21 | 30515 | 1 |
| 2026-10-31 | 2 | 86 | 1 |
| 2026-11-02 | 29 | 39450 | 1 |
| 2026-11-04 | 0 | 0 | 0 |

10-23 在本备份目录中无非 cron 消息，不代表当天没有对话；该日已有 smart-add，不应据此覆盖已有摘要。11-04 另对现存 sessions 的 898 个文件以及数据库进行只读检查，数据库读取完成、采集记录为 0、非 cron 转录记录为 0。此处只记录输入检查，不曾实跑 empty 发布。

修复已同步至 extensions 安装目录，共 8 个运行文件；6 个旧文件已在 ops/memory-engine 保留副本并逐字节核对。安装后的 wrapper 完成 10-21 备份预演和 11-04 常规预演，均退出 0、flush 未执行、模型请求 0。检查 smart-add、episodes、checkpoint-sources、checkpoint-summary-jobs、checkpoint-archives、checkpoint-projections 的文件内容和修改时间，前后未变化。配置检查为 CONFIG_OK。相关 112 项测试通过，静态检查通过（889 个已跟踪文件）。

结果记录：`/home/lionsol/.openclaw/ops/memory-engine/checkpoint-replay-fix-20261106-result.json`。没有重启 Gateway 或修改 cron job 配置；cron 每次启动新 Node 进程会读取本次安装文件。

## 后续真实运行与 audit 修复（2026-11-06）

EDi 已完成 8 个缺失日期的真实补跑；本端读取归档核对了全部 88 个摘要条目，批次全部完成，引用可读。索引中八个 episode 的 chunk 数依次为：10-21=33、10-22=23、10-24=8、10-25=6、10-27=17、10-28=2、10-31=2、11-02=6。语义正确性仍标记 NOT_CERTIFIED。

11-04 正常空白天实跑成功，但旧版把全量 sourceAudit 写进正文，产生 164306 字节的 episode 和 105 个 Core chunk。核对发现清单中有 898 个文件，其中 678 个是 trajectory JSONL 产物。现已修复采集过滤、缩减正文审计内容，重新运行该日期并做增量索引：

| 项目 | 修复前 | 修复后 |
| --- | ---: | ---: |
| episode UTF-8 字节 | 164306 | 866 |
| Core chunk | 105 | 1 |
| FTS 行 | 未单独计数 | 1 |

新快照只读取 220 个候选转录，按文件名排除了 1198 个 trajectory 产物（含元文件），没有目标日消息。旧快照 bb9bb357ef8d0ec1e4aac5a0f016f6fefdea7da2a26392d40c3d2d24a895d2fd 及完整 898 项清单仍在，哈希校验通过。smart-add/2026-11-04.md 仍未生成，八份补跑摘要的索引 chunk 数未变。

当前超时设置已记录回源码工作树：

- 单批 CLI 600000ms，写在不含凭据的 checkpoint-summary.env.example 中；部署时保留机器本地 checkpoint-summary.env，勿覆盖代理等本地设置。
- session-checkpoint.js 整轮 deadline 为 1800000ms（30 分钟）。
- 外部 cron 设置为 noOutputTimeoutSeconds=900、timeoutSeconds=3600；静默超时必须大于单批 CLI 超时。外部调度配置不由 env 文件修改。

新增 npm run checkpoint（调用现有 wrapper）和 npm run sync-index:incremental（调用既有索引同步且不强制重建）作为运维入口。audit 修复已同步到 extensions，相关测试 113 项通过，静态检查通过（889 个已跟踪文件），运行文件与源码逐字节一致。此处“源码尚未提交”是当时状态；随后已提交并推送为 8cfc061。

## 定时入口统一与日常承接核对（2026-11-06）

本轮开始时分支为 fix/checkpoint-source-facts-20261024，HEAD=8cfc061，与本地 origin 跟踪引用一致，工作树干净。旧 workspace/plugins/memory-engine 仍是独立 Git 工作树，main 领先 origin/main 62 个提交，并保有 9 个修改文件及未跟踪内容；本轮未改动该目录。

实际 Gateway 使用 /home/lionsol/.local/node24/bin/node（v24.19.0）。交互 shell 默认 Node v22.22.2 不满足当前 OpenClaw 要求，因此运维检查显式使用 Gateway 的 Node。

| 任务 | 北京时间计划 | 核对及处理 |
| --- | --- | --- |
| Memory Engine Nightly Maintenance | 每天 02:00 | 原来从旧副本执行；现改为 Node 24 直接执行 extensions/bin/nightly-maintenance-command.cjs --dry-run，cwd 同步改为 extensions |
| session-checkpoint | 每天 03:30 | 原已指向 extensions wrapper；保持原配置，静默超时 900 秒、总超时 3600 秒 |
| Memory Daily Stats | 每天 04:00 | 原来从旧副本执行；现改为 Node 24 直接执行 extensions/bin/memory-stats.js |
| memory-weekly-p2-stats | 每周日 05:00 | 原来从旧副本执行；现改为 Node 24 直接执行 extensions/bin/memory-weekly-stats.js |

通过 Gateway cron edit 修改三个既有任务，并逐项回读断言：payload 仅按计划改变 argv/cwd；schedule、enabled、delivery、sessionTarget 保持原值，payload 中超时等其他字段保持原值。所有任务（含停用任务）已无旧插件路径引用。未重启 Gateway。

安装目录的 nightly-maintenance-command.cjs 原来仍是旧版本，缺少 checkpoint 归档检查。已补齐该入口和 lib/checkpoint/archive-maintenance.cjs，二者与当前分支逐字节一致；其三个直接归档依赖也已核对一致。统计脚本在分支、extensions、旧副本三处原本逐字节一致，不需要覆盖。归档维护保持 --dry-run，未执行归档写入或裁剪。

复现入口是 npm run ops:cron:extensions，默认只生成切换计划；显式追加 -- --apply 才修改已存在的匹配任务。该脚本通过 Gateway CLI 更新，不直接编辑调度数据库，不创建新任务。再次运行时计划应为空。当前 helper 只识别本轮三种旧命令格式，遇到其他格式会停止。

### 已核实的日常运行与当前边界

- 2026-11-06 03:30 自然定时运行：targetDate=2026-11-05，耗时 108970ms，退出状态 ok；1/1 批次完成，生成 5 条摘要。
- 其结构化状态：status=valid_summary、summary_status=valid_summary、input_complete=true、core_ingestion=complete、publication_complete=true；business_complete=false。后者对应向量完成状态 limit_backlog、验证状态 unverified，不能表述为全链路完成。
- 该次日志记录 Lance limit backlog=1805，fingerprint_column_missing。这是 03:30 当时的计数，不是本轮对当前积压量的重新测量。本轮未修改 Lance 或 schema。
- 当时的 source snapshot 为 af4694ea401b03424f536d6638f22858efa8797e3943fc7afa6b1f83b0f40df1，archive 为 9409466f4e975326a973e62d4a60cd0b19587eacc0b55617b850944d398d8419。
- 03:30 运行早于当天后续 replay/audit 修复；它证明日常 derived 摘要已能完成，不单独证明后续全部修复已由自然调度执行。
- 当前 extensions wrapper 的 --check-config 返回 CONFIG_OK：derived、Codex CLI 0.163.0、gpt-6-luna/xhigh、200000/20000 字符、单批 600000ms。
- 当前 wrapper 不传日期的 --dry-run 正确解析 targetDate=2026-11-05，读取 2 条采集记录，计划 1 批；flush 未执行，模型请求、文件写入及数据库写入均为 0。
- 安装后的 maintenance --dry-run 成功：18 个 archive、9 条历史版本链接、36 个 projection、107 个 episode 文件（其中 18 个带 derived 引用）、202 个标记条目完成检查。semantic_correctness 仍为 NOT_CERTIFIED；未配置独立归档 backup，本次未创建 backup。
- 下一次自然 checkpoint 为北京时间 2026-11-07 03:30，完整切换后的自然定时结果尚未发生、未验收；后续应核对该轮目标日为 11-06，以及输入、摘要发布和向量状态各自的结果。

### 验证

相关测试 35 项通过、1 项外部样本测试未配置而跳过，无失败。独立工作树没有 node_modules，使用已有 test/checkpoint-dependency-loader.cjs 与 MEMORY_ENGINE_TEST_DEPENDENCIES 指向 extensions 依赖后完成测试；首次直接运行因缺少 better-sqlite3 未能启动，不是功能断言失败。helper 的真实 preview/apply/回读检查通过，新脚本 Node 语法检查、静态检查（889 个已跟踪文件）和 git diff --check 通过。本轮源码改动尚未提交。

## 日期归属与标题前缀修复（2026-11-07）

11 月 7 日 03:30 的自然 checkpoint 实际失败：目标日为 11-06，flush 和 Core 索引成功，但 target_date_ambiguous=1 导致模型未调用，并留下 1462 字节的 incomplete 占位。02:00 maintenance 和 04:00 daily stats 已从 extensions 新入口自然运行成功；每周 stats 的切换后首轮尚待 11-08。

本轮定位并修复两处问题：

- 当前 Core 兼容表没有 event_at 或 created_at。旧回退把重索引后的 updated_at 当成事件时间，使 11-05 文件的跨条目 chunk 进入 11-06 检查；同时可能漏掉次日才索引的 11-06 文件。共享日期筛选现对标准日期 smart-add 路径使用来源业务日期，精度仅到日；其他路径保留旧时间筛选。有 event_at 或 created_at 时仍优先使用事件时间，NULL event_at 不回退。此修复同时用于对账候选和数据库原文采集。
- 11-06 的首个 chunk 为第 1–30 行，唯一 session_flush 条目从第 3 行开始；固定的 Smart Added Memory 标题和空行不再制造歧义。纯固定标题不进入原文条目；未知前缀及跨条目 chunk 仍报告歧义。

相关 120 项测试全部通过，静态检查通过（889 个已跟踪文件），git diff --check 通过。同步前后的真实只读检查均确认：11-06 有 22 个目标 chunk，22 个可映射，0 个歧义。旧测试中 dry-run 会 flush、以及缺少空白天只读采集步骤的顺序预期已同步更新。

两个运行文件已安装到 extensions，与已测试源码逐字节一致。旧版回退副本保存在安装目录 runtime-backups/checkpoint-source-date-20261107/，两个 SHA-256 均与 Git 8cfc061 一致；安装后新 SHA-256 为：

- raw-log-db-collector.js：c516db3c3cf0e3718d6acb3aece9ce514748b01f0166df969a58ec5e0a200c68
- session-flush-reconciliation.js：c461c400ad7c6782602b6437d7b299e0e29c43310747ff089803d2a9d0f1608d

安装后的 --check-config 为 CONFIG_OK，仍是 derived / Codex CLI 0.163.0 / gpt-6-luna xhigh，输入 200000、输出 20000 字符，单批超时 600000ms。无需重启 Gateway，定时任务每次启动新 Node 读取安装文件。

### 11-06 手动重试结果

通过安装目录日常 wrapper 显式传入 --target-date 2026-11-06 重试。客户端调用超时后，后台进程继续运行；本轮先查进程再查产物，没有重复启动模型。14:30 的落盘结果为：

- episode 由 1462 字节占位变为 10157 字节，生成 12 条有损摘要。
- 1/1 批完成，模型调用 1 次，复用 0 次，输入 38184 字符、23 个来源。
- 原文快照：5974e0c93640ed4ffe791548e1d3b9c9eedd540fcc470ec69cc5bbdb3a3eb77a
- 摘要归档：110082de353c0e2a2b2d810f5a17ff8310663fe2f6179ef5dca85859270d3bc6
- 批次 job：c03175832531f9f8c831a07e58fc13d1e4bbacceb41ace43409879d7016fbb2b
- 归档维护 --dry-run 正常退出；semantic_correctness 继续为 NOT_CERTIFIED。
- 增量索引同步成功：183 个文件已索引，更新 1 个文件，未强制重建。Core 查询确认该 episode 的 15 个 chunk 包含新归档的全部 12 个条目引用。

原调用的最终 stdout 因客户端超时未完整取回，因此本轮不声明最终向量完成状态或 business_complete=true。Lance 积压和 fingerprint 缺列继续单独处理。此次为手动重试；完整修复后的下一次自然 checkpoint 是 11-08 03:30，仍需核对。

本轮源码改动尚未提交。

事实边界不变：checkpoint 曾停用的具体时间和原因未知；跨日误写的具体调用入口未复现，不能写成根因已确定。
