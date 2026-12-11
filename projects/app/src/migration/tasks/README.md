# 系统升级任务

任务按首次发布版本与稳定任务 ID 组织，目录规范为 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_<name>/`，并在 `projects/app/src/migration/registry.ts` 注册。

> 注：v4.18.0 升级任务已随版本线清理；v4.19+ 仅通过升级注册表追加新版本任务。冷启动空实例首次读取 `defaultConfig.json` 初始化配置域的能力保留于 `packages/service/common/system/systemInstanceConfig/defaultConfig.ts`，在 App 启动阶段执行。

## 4.19.0 模型迁移

| 任务 | 执行方式 | 作用 |
| --- | --- | --- |
| `20261208_cleanup_invalid_models_and_init_issues` | 独立执行 | 修复存量模型引用并初始化问题标记，失效索引模型统一指向已软删除的占位模型 |
| `20261209_cleanup_mongo_indexes` | 启动阻塞 | 补建未删除模型的唯一索引，退役两条旧唯一索引 |

App 等待索引切换完成，重新加载模型并启动业务服务。随后，存量模型引用回填进入独立后台队列。

## 废弃 MongoDB 索引按版本清理约定

- 后续任意版本需要退役 MongoDB 索引时，统一按 Expand-Contract 两版本收缩：N 版移除 Schema/DAL 索引声明与查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 新增独立迁移任务并追加至 `systemMigrations` 末尾。
- 所有版本复用 `projects/app/src/migration/mongoIndexCleanup.ts` 的 `createMongoIndexCleanupMigration`，固定包含 `cleanup` 与 `validation` 两阶段、采用幂等全量重跑，并严格按 `name + key + 完整 options` 匹配删除，同时遵循 `MONGO_DEPRECATE_INDEX` 开关。
- 凡由新索引替代的退役项必须声明 `requiredIndexes`：迁移在删除前会通过 `hasMatchingMongoIndex` 持续轮询确认前置替代索引已提交完成、非隐藏且可供查询规划器使用（排除构建中与隐藏索引），未就绪或超时时保守保留旧索引并报错待重试，避免大表异步建索引期间回退全表扫描。

本次模型唯一索引按确认的维护窗口一次性切换。先停止所有能写入 `ai_models` 或补建旧索引的旧版节点，再启动新版 App。`20261209_cleanup_mongo_indexes` 补建 `fg_ai_model_system_name` 和 `fg_ai_model_member_name`，确认就绪后精确退役 `scope_1_model_1` 和 `scope_1_tmbId_1_model_1`。旧索引仍存在且 `MONGO_DEPRECATE_INDEX=false`，或旧索引签名与预期不符时，迁移保留索引并等待运维修复。软删除后可重建同名模型。若需回滚到旧版唯一约束，使用升级前的数据库备份。

## 手动触发任务

需要管理员确认升级前提的任务可声明 `manual: true`。存在执行依赖时，通过 `dependsOn` 声明注册表中更早的前置任务 ID；启动、重试和 runner 执行均要求前置任务已成功。默认自动任务不受影响。

- 首次原子初始化为 `waiting`，管理端显示“待手动执行”；runner 跳过该任务继续后续自动任务，不占用 lease、不阻塞 readiness。
- 管理员确认任务说明中的前提后点击“执行迁移”，API 原子把 `waiting` 改为 `pending` 并唤醒 runner。重复点击不会重置执行中的任务。
- 首次入队后复用标准 lease、checkpoint 和进度机制；进程中断自动接管，明确失败由管理员修复后使用“重试”。
- `manual` 不得与 `independent` 或 `delay` 同时启用。后续自动任务不得依赖尚未手动执行的任务。
- 手动触发不会自动检测集群升级完成，执行前需按任务说明确认升级前提。
