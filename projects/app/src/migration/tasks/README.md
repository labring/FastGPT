# 系统升级任务

任务按首次发布版本与稳定任务 ID 组织，目录规范为 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_<name>/`，并在 `projects/app/src/migration/registry.ts` 注册。

> 注：v4.18.0 升级任务已随版本线清理；v4.19+ 仅通过升级注册表追加新版本任务。冷启动空实例首次读取 `defaultConfig.json` 初始化配置域的能力保留于 `packages/service/common/system/systemInstanceConfig/defaultConfig.ts`，在 App 启动阶段执行。

### v4.19.0

| 任务 | 调度 | 职责 |
| --- | --- | --- |
| `20261210_migrate_chat_interactive_checkpoints` | 延迟自动（`delay`） | 后台自动分批将活跃末尾交互断点迁入 `chat_checkpoints`，并清理 `chatitems` 历史交互运行态字段与旧断点记忆以释放文档空间 |
| `20261213_reconcile_dataset_storage` | 管理员手动（`manual`） | 备份后暂停相关写入，确认旧节点退出、向量表及公私桶均由当前 Mongo 实例独占。对缺向量的已完成文本分块登记整块重建（可能产生模型费用），按范围核对并登记孤儿向量删除。无匹配引用或有在途写入时保护向量。文件按对象复查后直接补删，不可自动回滚。成功表示文件核查和删除已完成，向量补写与删除已登记，由现有队列异步执行。 |

#### 文件补删范围

- 私有桶按 `dataset/` 读取。知识库不存在的对象单独计数。仍存在的库保留集合的 `fileId`、其派生解析目录、独立图片 `imageId`，以及正文、历史版本、索引、草稿和 QA 训练中的图片引用。源文件与独立图片共用文件路径，未引用的独立图片归入源文件。未知子目录不判断。
- 两个桶按 `chat/` 读取，兼容历史应用路径。按来源类型、来源 ID 和 chatId 检查会话是否存在，保留软删会话、不同用户目录及仍存在的会话下所有附件，不逐条查消息。结果按对象数计，排除已登记上传或删除的对象。最多展示 10 个知识库和 5 个会话范围，特殊或过长的 chatId 用摘要代替。
- 私桶的 `dataset/`、私桶及公桶的 `chat/` 各自独立判断，至少有一个对象能匹配 Mongo 才允许补删。缺少匹配证据、无法确认归属或修改时间、任务开始前 24 小时内修改的对象均保留。时间依据为存储服务返回的最后修改时间，重试沿用首次启动的截止时间。此任务不会定期重跑。
- 每批删除前绕过缓存复查主库引用和 `s3_ttls`，只删除归属判断未变的完整对象键，并清理其下载别名。通用队列还会删除源文件的解析目录，可能波及同名文件或分块仍在使用的图片，因此这次存量迁移使用精确批删。删除期间不要恢复写入或复用对象键，Mongo 查询和存储删除不能原子提交。恢复已删文件需要备份或存储版本。
- 部分删除失败会中断任务。分页标记可能含文件名，重试时从文件阶段起点重新检查，已删除的对象自动跳过，结果只统计最后一次文件扫描。候选按原因分类，同时展示实际删除数和保留数。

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
