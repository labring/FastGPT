# 系统升级任务

任务按首次发布版本与稳定任务 ID 组织，目录规范为 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_<name>/`，并在 `projects/app/src/migration/registry.ts` 注册。

> 注：v4.18.0 升级任务已随版本线清理；v4.19+ 仅通过升级注册表追加新版本任务。冷启动空实例首次读取 `defaultConfig.json` 初始化配置域的能力保留于 `packages/service/common/system/systemInstanceConfig/defaultConfig.ts`，在 App 启动阶段执行。

### v4.19.0

| 任务 | 调度 | 职责 |
| --- | --- | --- |
| `20261210_migrate_chat_interactive_checkpoints` | 延迟自动（`delay`） | 后台自动分批将活跃末尾交互断点迁入 `chat_checkpoints`，并清理 `chatitems` 历史交互运行态字段与旧断点记忆以释放文档空间 |
| `20261213_reconcile_dataset_storage` | 管理员手动（`manual`） | 确认旧节点退出、Mongo 和向量表属于同一实例且没有共用后执行。对缺向量的已完成文本分块登记整块重建（可能产生模型费用），按范围核对并登记孤儿向量删除。无匹配引用或有在途写入时保护向量。私桶只统计知识库不存在的文件，展示至多 10 个示例库 ID。成功表示对账和登记完成，实际写入、删除由现有队列异步执行。 |

## 废弃 MongoDB 索引按版本清理约定

- 后续任意版本需要退役 MongoDB 索引时，统一按 Expand-Contract 两版本收缩：N 版移除 Schema/DAL 索引声明与查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 新增独立迁移任务并追加至 `systemMigrations` 末尾。
- 所有版本复用 `projects/app/src/migration/mongoIndexCleanup.ts` 的 `createMongoIndexCleanupMigration`，固定包含 `cleanup` 与 `validation` 两阶段、采用幂等全量重跑，并严格按 `name + key + 完整 options` 匹配删除，同时遵循 `MONGO_DEPRECATE_INDEX` 开关。
- 凡由新索引替代的退役项必须声明 `requiredIndexes`：迁移在删除前会通过 `hasMatchingMongoIndex` 持续轮询确认前置替代索引已提交完成、非隐藏且可供查询规划器使用（排除构建中与隐藏索引），未就绪或超时时保守保留旧索引并报错待重试，避免大表异步建索引期间回退全表扫描。

## 手动触发任务

需要管理员确认升级前提的任务可声明 `manual: true`。存在执行依赖时，通过 `dependsOn` 声明注册表中更早的前置任务 ID；启动、重试和 runner 执行均要求前置任务已成功。默认自动任务不受影响。

- 首次原子初始化为 `waiting`，管理端显示“待手动执行”；runner 跳过该任务继续后续自动任务，不占用 lease、不阻塞 readiness。
- 管理员确认任务说明中的前提后点击“执行迁移”，API 原子把 `waiting` 改为 `pending` 并唤醒 runner。重复点击不会重置执行中的任务。
- 首次入队后复用标准 lease、checkpoint 和进度机制；进程中断自动接管，明确失败由管理员修复后使用“重试”。
- `manual` 不得与 `independent` 或 `delay` 同时启用。后续自动任务不得依赖尚未手动执行的任务。
- 手动触发不会自动检测集群升级完成，执行前需按任务说明确认升级前提。
