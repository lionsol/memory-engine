# 显式 Top-3 检索策略（实验）

仅适用于 memory_engine 的 search 动作与 memory_engine_search。策略来自受信任的插件配置，不读取用户请求中的策略、模型或服务地址。省略 explicitSearchStrategy 或选择 legacy 保留原有逻辑，含已配置的旧重排策略。新模式只对 Top-3 生效，其他深度使用原基础检索，不调用新重排器。AutoRecall 不接收这些覆盖项。

|explicitSearchStrategy|双通道候选排序|重排|
|---|---|---|
|fast|自适应融合|无|
|balanced|自适应融合|至少四条候选且第一与第四名分差小于 0.35|
|accurate|自适应融合|不做分差筛选|

## 配置

只开启本地融合的插件配置片段

```json
{ "explicitSearchStrategy": "fast" }
```

显式搜索调用外部服务的配置片段

```json
{
  "explicitSearchStrategy": "balanced",
  "explicitSearchRerankProvider": { "enabled": true }
}
```

启用远程模式将向硅基流动发送查询和经过 Canonical 核验的候选正文。须先确认数据发送权限、凭据与费用预算。balanced 和 accurate 使用 Qwen3-Reranker-8B，最多十条、每条 2000 个 Unicode 码点，总计 20000，沿用 2500 ms 截止时间。已有 legacy 服务配置使用 0.6B。切换策略会影响模型和计费。无提供商或缺少密钥时仅做本地融合。控制实验配置与远程提供商保持互斥。fast 不增加远程重排调用，原有向量查询仍按宿主设置执行。

只在 LanceDB 向量与 FTS 两通道同时有候选时改变排序。每个通道单独归一化至 [0,1]，同分取 0.5，未入选取 0。向量最高原始分小于 0.1 时两路等权，否则向量占 70%。保留 RRF、类别、时间、置信度及外部来源加分。平分按向量原序再按全文原序。阈值为特定向量配置的开发集经验值。其他后端、额外通道、重复 ID、无效分值保持基础排序，跳过新重排。

debug.explicit_ranking.decision 记录策略判定。实际远程执行状态以 debug.explicit_search_rerank.rerank.status 为准。未配置重排时后者不存在。重排失败或超时沿用经过核验的本地次序，Canonical 读取及投影错误仍按原有契约处理。回滚时恢复先前的策略和提供商配置；若需完全关闭远程重排，还须将 explicitSearchRerankProvider.enabled 设为 false。

本阶段未引入查询指令或双查询 RRF。注意两套公开数据均参与过参数选择，离线缓存回放无法验证远程延迟、端到端问答或中文效果。
