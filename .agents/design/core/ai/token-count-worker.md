# Token 计数 Worker

服务端从 `packages/service/common/string/tiktoken` 调用计数。App 与 Pro 的预热和按需建池共用 `worker/tokenWorkerConfig.ts`。每个进程按可用 CPU 创建 1 到 4 个线程。计数线程完成 10,000 个任务后回收，以降低反复初始化词表的开销。其他 Worker 的回收策略不变。

## 预算和计量

- 查询、聊天消息、工具参数、上下文保留和用量兜底使用 `o200k_base` 的普通文本计数。保留角色固定开销、历史推理、工具调用和媒体占位规则。供应商返回的有效用量优先。
- 重排过滤空文档后，按单条上限 `maxToken` 和单次总量 `maxBatchToken` 中较小的有效值扣除查询。单条上限沿用剩余预算不超过 500 时拒绝的规则。两项均未配置时跳过 Token 预计算，仍按需估算用量。
- 仅配置单条上限时，UTF-8 字节数不超过剩余预算的文档可跳过精算。配置单次总量时对所有片段计数。超长文档先切分，按原顺序加入请求，加入下一片会超过总量或单次最大候选数 `batchSize` 时换批。每批计一次查询。
- 请求串行发送并逐批限流。一次检索的基线和同义词重排共用一条计费记录，汇总所有已完成批次的用量后只上报一次。异常或取消时仍计入已完成批次，没有用量时不生成记录。多批结果按原文档 ID 取最高分，统一排序后截取 Top N。仅适用于同一查询的分数可跨批比较的模型。
- 需要精算的文档按 10 篇和 64 KiB 两个上限分批，单篇超出体积上限时单独派发。每次重排最多并发两批。取消、计数失败或切分失败时停止派发后续批次，已派发的任务可完成。基线重排错误向上层传播，同义词第二路仍由原流程降级。
- Agent 压缩按原子消息组批量计数，保留原有的尾部选择和持久化预算。文档切分 Worker 仍使用原 JS 计数器。

## 观测

复用现有 OTel 导出设置。打开 `METRICS_ENABLE_OTEL` 并配置指标接收地址（如 `METRICS_OTEL_URL`）后，可按下表查看。指标不包含原文、请求 ID、模型名或租户标识。

| 指标 | 维度 | 含义 |
| --- | --- | --- |
| `fastgpt.token.worker.tasks` | source, outcome | 每个任务结束时计一次，含失败和取消 |
| `fastgpt.token.worker.queue.duration` | source | 提交至派发的毫秒数，含调度开销 |
| `fastgpt.token.worker.execution.duration` | source, first_task | 派发至主线程收到终态的毫秒数，包含线程启动、跨线程传输和分词 |
| `fastgpt.token.worker.created` | kind | 首次扩容为 initial，补充历史容量内的空缺为 replacement |
| `fastgpt.token.worker.input.size` | source, engine | 成功业务任务实际分词文本的 UTF-8 字节总数，已替换媒体占位符 |
| `fastgpt.token.worker.batch.size` | source, engine | 成功业务任务内的 prompt 或消息条数，消息组按消息数求和 |
| `fastgpt.token.rerank.documents` | decision | 非空候选按字节预判分为 byte_bound 和 tokenize，记录判断时的数量 |

按 `source` 对比等待和执行 P95/P99，单独查看预热 `preload` 和每个线程的首个任务。重排查询与文档、召回、索引、向量化、聊天、Agent 上下文与压缩分别统计。用量兜底按重排、向量化、LLM、反向调用拆分。预判命中率为同一时间窗内 `byte_bound` 增量除以两项增量之和。结合服务的进程 RSS 观察词表常驻成本。

## 构建、降级与兼容性

App 和 Pro Admin 的 `build:workers` 将锁定版本的 `@goliapkg/tiktoken-wasm` 及其词表随 Worker 复制到运行目录。每线程首次计数时加载一次。加载或计数失败时记录一次 `worker.token.wasm_fallback`，当前批次整批改用 JS 重算，此线程后续任务继续使用 JS。新线程会重新尝试 WASM。JS 分词异常的单条文本沿用字符长度兜底，并记录 `worker.token.js_fallback`。

业务调用的返回值仍为数字或数字数组。Worker 内部响应增加引擎和字节数，构建、发布和回滚时主程序和 Worker 产物应来自同一版本。各实例独立持有本地线程，滚动升级不跨实例传递此消息。Pro Admin 构建镜像时检查分词器的 WASM 文件，缺失则构建失败。无需迁移数据、重建索引或修改公开接口。

少量 Unicode 边界的计数会改变，例如普通文本 `a\uFEFFb` 从旧 JS 的 4 变为 WASM 的 3。接近阈值时，可能影响上下文裁剪、文档拆分和上游缺失用量时的估算。回滚到旧版会恢复原计数规则。
