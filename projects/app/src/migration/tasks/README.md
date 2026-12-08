# 系统升级任务

任务按首次发布版本与稳定任务 ID 组织。4.18 配置相关任务尚未发布，已统一为 `4180/20261116_migrate_system_configs`（系统配置迁移），注册表中仅保留一个配置任务。

| 任务 | 调度 | 职责 |
| --- | --- | --- |
| `20261116_migrate_system_configs` | 启动阻塞 | 统一导入、清理、补齐并校验系统配置 |
| `20261120_migrate_model_pricing` | 独立执行 | 模型价格迁移（回填 STT/TTS 计价类型并转换 LLM 阶梯上限至 K Tokens） |
| `20261022_initialize_dataset_vector_indexes` | 普通自动 | 初始化知识库向量索引 |
| `20261104_backfill_chat_publish_source` | 独立执行 | 回填聊天发布来源 |
| `20261104_backfill_openapi_key_type` | 独立执行 | 回填 OpenAPI Key 类型 |
| `20261120_clean_api_dataset_system_root` | 手动执行 | 待所有主服务与 Pro 升级至新版后手动触发，清理 API 知识库历史 `SYSTEM_ROOT` 哨兵节点并回填 `Dataset.syncAll` |
| `20261123_cleanup_mongo_indexes` | 独立执行 | 清理历史废弃 MongoDB 索引（按名/键/选项精确匹配，遵循 `MONGO_DEPRECATE_INDEX`） |
| `20261117_migrate_sandbox_to_opensandbox` | 手动触发 | 存量 Sealos Devbox、旧 OpenSandbox 持久卷与 `.zip` 流式转码迁移至 OpenSandbox `.tar.zst` |
| `20261117_cleanup_legacy_sandbox_resources` | 手动触发 | 核验并清理历史 Sealos Devbox、旧持久卷与旧 `.zip` 遗留资源 |
| `20261125_backfill_model_reasoning_effort_list` | 手动触发 | 按插件预设回填存量 LLM 缺失的可用思考等级（`reasoningEffortList`），保留已手工配置项 |
| `20261127_cleanup_agent_engine_config` | 独立执行 | 清理实例功能配置（`feature`）中已下线的 `agentEngine` 覆盖项与默认值标记 |
| `20261208_align_outlink_app_ownership` | 启动阻塞 | 在启用应用所属团队查询作用域前，将历史（如 v4.18.0 `root` 跨团队代管）写入登录团队的 `outlinks`（Playground 与发布渠道）原地对齐至关联 `apps.teamId` / `apps.tmbId`；改写跨团队发布渠道前先为关联历史会话预绑未回填 `publishSource.id` 并同步对齐关联会话 `teamId`，保留原配置与 `shareId` 并处理既有目标记录 |
| `20261208_reconcile_outlink_chat_ownership` | 手动触发 | 依赖 `20261208_align_outlink_app_ownership`；待集群所有旧版 App/Pro 节点退出并排空在途对话写入后手动触发，对全部可恢复发布渠道（含已对齐至目标团队的渠道）按已绑定 `publishSource.id`（及唯一可归属的未回填 `shareId`）修复滚动升级期间被旧节点 `finalizeChatRound` 写回旧团队的关联会话归属，并补齐升级窗口期新增跨团队渠道，最终校验确认零残留未对齐会话 |

## 废弃 MongoDB 索引按版本清理约定

- 后续任意版本需要退役 MongoDB 索引时，统一按 Expand-Contract 两版本收缩：N 版移除 Schema/DAL 索引声明与查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 新增独立迁移任务并追加至 `systemMigrations` 末尾。
- 所有版本复用 `projects/app/src/migration/mongoIndexCleanup.ts` 的 `createMongoIndexCleanupMigration`，固定包含 `cleanup` 与 `validation` 两阶段、采用幂等全量重跑，并严格按 `name + key + 完整 options` 匹配删除，同时遵循 `MONGO_DEPRECATE_INDEX` 开关。
- 凡由新索引替代的退役项必须声明 `requiredIndexes`：迁移在删除前会通过 `hasMatchingMongoIndex` 持续轮询确认前置替代索引已提交完成、非隐藏且可供查询规划器使用（排除构建中与隐藏索引），未就绪或超时时保守保留旧索引并报错待重试，避免大表异步建索引期间回退全表扫描。

## 系统配置迁移

本任务位于 v4.18.0 注册表首位，由启动计划按 `blockStartup` 提取并优先执行。所有 App 节点等待迁移成功后重新加载配置与模型，再启动业务和其他后台迁移。迁移失败时不放行业务启动，修复原因并重启迁移 owner 后接管重试。

同一个任务、同一个 lease/runId，依次执行以下阶段，任一阶段失败均不得标记任务成功：

1. `inspect`：检查旧 Mongo 配置与历史 ENV；仅当实例集合为空时读取 App 工作目录下可选的 `defaultConfig.json`。不满足新保存规则的历史值保留并按字段路径告警，不因校验失败丢弃字段。
2. `migrate`：按域创建缺失文档或补充缺失叶子，保留管理员已有值和显式默认意图。文件使用当前实例配置域格式，仅参与首次初始化。
3. `cleanup`：清理当前 Schema 明确废弃的字段及相应默认值标记。现行字段不得登记为废弃项。
4. `backfill`：先将旧套餐合入 `commercial.subPlans`，公告及两类广告合入 `operations`，迁入其他辅助 scope；再补齐外链检查、Agent Sandbox 代理、Code Sandbox/MCP SSE、模型下架短信、超卖系数、文件域名、HTTP/Cookie 策略、自定义域名部署参数。配置约束仅告警，按 revision CAS 写入并保留已有值与显式清空。
   最后按 secret 注册表将已有非空明文加密为 `{ secret: 密文 }`，所有回填读写统一通过解密/加密边界；revision CAS 保留并发修改，已有密文复用，重复执行不改变 revision。
5. `validate`：重新检查全部域、旧值缺口、废弃字段及各补齐目标的持久化依据。Schema 默认值本身不等于迁移完成；不满足新保存规则的历史值仅告警，数据库错误、CAS 冲突或目标缺失仍失败。

旧配置中的数值字段通过 `NumSchema` 兼容数字字符串（如 `"4"` → `4`）；不符合目标域整数、范围等保存约束的旧值保留并告警，不强制转成 `0`。旧布尔字段可将有明确语义的历史值（如 `0`／`1`、`"false"`／`"true"`）转换成布尔值，无法确定语义的值保留供修复。已有实例值和显式默认意图仍优先。正常管理保存继续严格校验合并后的完整域，并返回带域前缀的字段错误，供管理员修复。

已有 `security.overrides` 根值损坏时，迁移保留原值，跳过该域的叶子补写；数据库缺少该域仍按正常规则补建。运行时为登录和会话使用内置默认值，外链和跨域读取继续受限，管理员可登录后显式保存修复。

Pro 启动及轮询始终按已有 scope 与 Schema 默认值合成完整快照，不以迁移状态阻塞读取；本任务写入后由版本变化驱动刷新。Pro ENV 独立按差异发布，实例 ID 首建及授权变更等写入保留必要迁移检查。刷新失败保留上一有效快照并重试。旧 Mongo 配置统一按类型筛选、`_id` 倒序选取，不以 `createTime` 决定迁移来源。

旧 `EVAL_CONCURRENCY` 不导入，评估并发的新配置默认 `3`；Cookie Secure、共享 HTTP 响应上限和 Sandbox 两个超卖系数只从 App 进程 ENV 导入，Pro 同名 ENV 不参与。已有实例值和显式默认意图仍优先。

采用幂等全量重跑，不保存 checkpoint。失败后由框架使用新 runId 从检查阶段重试；成功步骤可安全重复执行，已写入配置不被重放覆盖。开发期已有成功记录不会自动重跑新增的加密步骤，需在备份后重跑本任务。成功后 Runner 跳过整个任务，不在后续启动重新导入旧 ENV，也不保留开发期拆分任务的注册或状态兼容层。未来已发布后的变更应追加新任务。

实现均归属同一目录：`index.ts` 编排五阶段，`service.ts` 处理旧值转换与域迁移，`cleanup.ts` 清理废弃字段，`subservices.ts` / `backfill.ts` 处理域内补缺，`env.ts` 读取历史环境变量，`defaultConfig.ts` 负责首次文件初始化。对应测试在 `projects/app/test/migration/tasks/4180/20261116_migrate_system_configs/`。

配置权威边界与字段说明见 [Admin 实例配置与环境变量边界](../../../../../.agents/design/common/admin-instance-config-env-boundary.md)。状态、进度和错误数据由 Runner/Context 管理，开发约定见[系统升级脚本技能](../../../../../.agents/skills/system/system-migration-development/SKILL.md)。

`proEnv` 是同集合中的特殊 scope，仅由 Pro 启动根据 ENV 发布；不属于 11 个可配置业务域，defaultConfig.json 和管理 API 不允许写入。Pro 先发布不会影响 App 业务域的首次初始化或迁移完成判断。

`system_instance_configs` 共 17 个 scope：上述 11 个业务域，以及 proEnv、license、instanceId、modelStatusProbe、moderationPolicy、operations 六个辅助 scope。套餐保存为 `commercial.subPlans`，与商业配置共用 revision；`operations` 包含 systemMsgModal、operationalAd、activityAd 三个子对象，局部保存不会覆盖其他子项。license 保持独立，proEnv 仍只由 ENV 发布。

合并迁移优先保留新目标，其次读取开发期旧 `system_instance_configs` scope，最后读取旧 `systemconfigs`；诊断配置约束后，在同一事务中迁入、复验承接结果并删除四个开发期旧 scope，保留原始 `systemconfigs` 作为迁移来源。配置更新只轮询 `domain/_id/revision`，不保留配置 Change Stream 监听。

## 手动触发任务

需要管理员确认升级前提的任务可声明 `manual: true`。存在执行依赖时，通过 `dependsOn` 声明注册表中更早的前置任务 ID；启动、重试和 runner 执行均要求前置任务已成功。默认自动任务不受影响。

- 首次原子初始化为 `waiting`，管理端显示“待手动执行”；runner 跳过该任务继续后续自动任务，不占用 lease、不阻塞 readiness。
- 管理员确认任务说明中的前提后点击“执行迁移”，API 原子把 `waiting` 改为 `pending` 并唤醒 runner。重复点击不会重置执行中的任务。
- 首次入队后复用标准 lease、checkpoint 和进度机制；进程中断自动接管，明确失败由管理员修复后使用“重试”。
- `manual` 不得与 `independent` 或 `delay` 同时启用。后续自动任务不得依赖尚未手动执行的任务。
- 手动触发不会自动检测集群升级完成，执行前需按任务说明确认升级前提。

当前 4.18.0 包含手动任务 `20261110_migrate_sql_fulltext`：各原生全文向量库在 `init()` 启动初始化时统一补齐全文列并异步后台建索引（PG 启用内置 `btree_gin` 并使用 `CREATE INDEX CONCURRENTLY` 在线建联合 GIN 索引），不阻塞启动；待集群所有节点升级完毕、旧训练任务排空后由管理员手动触发迁移，统一完成列/索引就绪核验（含无效索引兜底重建）、逐记录校验与分批回填、最终完整性校验。各向量库的物理缺行使用知识库配置的 embedding 模型补建，CAS 只替换缺失项 ID，免 FastGPT 余额检查及扣费。最终验收核对目标和版本并运行固定查询。`TMP_MIGRATE_FULL_TEXT=true` 时保持读旧全文并双写。管理员确认迁移成功后移除变量并重启，才切到当前向量库的原生全文。未配置或关闭变量的节点直接读写原生全文。迁移成功前切换可能使纯全文和混合检索报错或漏掉历史全文命中。

## 前置依赖（沙盒手动迁移任务）

`dependsOn` 是成功前提，不是额外的执行模式。当前注册表中以下手动任务显式声明了前置依赖：

- 4.18.0 手动清理任务 `20261117_cleanup_legacy_sandbox_resources` 声明 `dependsOn: ['20261117_migrate_sandbox_to_opensandbox']`，确保仅在存量沙盒全部迁入 `.tar.zst` 后才允许执行历史资源清理；
- 4.18.1 手动收尾任务 `20261208_reconcile_outlink_chat_ownership` 声明 `dependsOn: ['20261208_align_outlink_app_ownership']`，确保在启动期渠道归属对齐完成且集群所有旧版 App/Pro 节点退出排空在途对话写入后，由管理员触发对全部已绑定渠道关联会话执行最终归属收敛与校验。
