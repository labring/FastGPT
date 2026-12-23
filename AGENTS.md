# FastGPT 仓库协作指南

FastGPT 是使用 pnpm workspaces 的 AI Agent 构建平台。开发环境按根 [package.json](./package.json) 的 `engines.node` 和 `packageManager` 配置。启动、构建和测试入口见[开发命令](./.agents/code/commands.md)。

## 开发约定

按五步自查，按触发条件展开专项。每项在工作过程中标记一种状态，同一检查的证据只记一次。仅勾选通过项，无需改写清单文件或把整表贴进 PR。

| 状态 | 判定与处理 |
| --- | --- |
| 通过 | 有对应的代码位置、命令结果或实测值。行为结论必须有实测依据 |
| 失败 | 指出预期与实际的差异，修复后复验 |
| 不适用 | 说明未触发的依据。相同原因可合并记录 |
| 未验证 | 说明原因、影响和补验方法。环境受限或未执行不能算通过或不适用 |

影响行为的需求歧义、破坏性操作须先向用户确认。**修改任何部署相关的 `.yml` 或 `.yaml` 前必须获得用户明确确认。** 代码与文档不一致时，列出代码位置、文档条款、两种做法对调用方和已发布数据的影响及建议，确认后再决定分歧部分。已有明确决定的，引用该决定。

### 第一步 明确目标

- [ ] 制定或调整方案、修改代码或测试前，先读[代码规范](./.agents/code/syntax.md)、[工程设计原则](./.agents/code/design-principles.md)及[适用专项规范](#按改动查规范)。结合[设计文档](./.agents/design/)、现行实现、调用方和测试确认改前行为。
- [ ] 用一个场景写清入口、预期变化、必须保留的行为和最终观察者。单次变更只做一个目标，跨层大需求优先按「底层契约/DAL → 核心业务与迁移 → UI/SDK/文档」拆分提交。
- [ ] 按[技术方案选型](#技术方案选型)检索已有实现与测试夹具，明确复用方案。
- [ ] 修复问题（含 review）按[根因修复规范](./.agents/code/root-cause-fix.md)写清根因与不变量，在归属层修正并查全对称入口。

### 第二步 选定反例

- [ ] 编码前沿真实调用链明确权威状态源、DAL 边界及受影响的读写方。涉及存量数据或 `pro` 时明确新旧版本共存窗口，涉及异步流程时明确并发、取消与失败回滚的处理方式。
- [ ] 除正常路径外，至少选一个能暴露错误实现的相邻场景，如更换入口、旧数据编辑后再读、取消与完成交错。先写清预期结果、观察点和不应发生的副作用。

### 第三步 核对实际改动

- [ ] 对本轮 diff 逐项执行[代码自查清单](./.agents/code/syntax.md#代码自查清单)。沿调用链补查受影响的模块，执行所有命中的[专项检查](#按改动查规范)。
- [ ] 对照原目标清理无关改动及改方案后失效的实现、契约、测试和 i18n key，不丢弃用户已有改动。

### 第四步 验证结果

- [ ] 按[行为验证](#行为验证)实测正常路径、原问题、反例和关键风险，覆盖全部核心需求。重构须验证保留行为，新增分支和受影响的调用方须补验。
- [ ] 完成[测试与 lint](#测试)。纯文档改动核对引用、示例和现行规则的一致性，不虚构业务场景。

### 第五步 核对最终提交

- [ ] 推送前用最终 diff 复核范围与边界，改动影响已有证据时重新验证。创建或更新 PR 时，按 [create-pr](./.agents/skills/system/create-pr/SKILL.md) 确认范围、对齐基线并执行[推送前验证](./.agents/skills/system/create-pr/SKILL.md#推送前验证)。

## 技术方案选型

1. 优先复用项目[已有机制](./.agents/code/design-principles.md#常用机制的首选方案)，与现行规范冲突的历史写法除外。
2. 项目内无合适方案时，优先采用行业标准、协议或成熟实践，避免自造非标设计。
3. 单一方案无法覆盖或有多条成熟路线时，组合或横向比较，说明取舍、利弊与适用边界后给出推荐。
4. 对用户自提方案同样分析合理性、边界、维护成本与兼容性。与前三类方案比较，发现明显缺陷或更优替代时说明依据，确认后再推进。

## 按改动查规范

按实际行为判断，可同时命中多行。设计时读对应规范，完成后逐项核对。

| 触发条件 | 必查项 |
| --- | --- |
| API 路由 | 按 [API 开发规范](./.agents/skills/system/api-development/SKILL.md)同步合约与 OpenAPI，执行[审查检查清单](./.agents/skills/system/api-development/SKILL.md#审查检查清单)。错误分类见[请求入参错误设计](./.agents/design/api/zod-request-parse-error-handling.md) |
| `packages/dal/db/**`、`pro/admin/src/dal/**`，或 Service/编排层开启事务、注入仓储 | 先识别 [DAL 核心不变量](./.agents/code/dal.md#0-核心不变量)，按规范执行并逐条核对[评审速查清单](./.agents/code/dal.md#8-评审速查清单)。存量迁移另按 [multi-db-repo-refactor](./.agents/skills/system/multi-db-repo-refactor/SKILL.md) 保持 1:1 行为等价 |
| OceanBase 仓储、DDL 或迁移 | 开发与审查共用 [OceanBase 接入与审查统一规范](./.agents/code/oceanbase.md)（仅 `refactor-dal` 标签要求 MongoDB 零改动，其他 PR 可同步修改双引擎。结果一致允许实现过程差异，严禁平行 `helpers.ts` 与重复实现） |
| 批量读写、级联删除、全量同步或重建 | 按[批量操作选型](./.agents/code/design-principles.md#批量操作选型)核算单次请求的下游规模、原子生效范围和中断后的接管方，即使只传一个父 ID |
| 持久化结构、配置默认值、公开 API/SDK 或跨仓共享能力 | 查[契约兼容与跨仓联动](./.agents/code/syntax.md#契约兼容与跨仓联动)。设计文档或 PR 写明存量、滚动升级、回滚影响与升级动作。升级文档与部署模板由版本发布时统一更新 |
| 新增或修改自动升级任务 | 执行[系统迁移规范](./.agents/skills/system/system-migration-development/SKILL.md) |
| GitHub Actions workflow | 按[双轨同步规则](./.agents/skills/system/ci-workflow-sync/SKILL.md)核对 Forgejo 对应项 |

### 数据库与索引规范

- [ ] 新建或迁移 DAL 集合使用 `@fastgpt/dal/db/mongo/collection` 的 `defineMongoCollection`，传原生 `Schema` 与显式 `indexes`。存量未迁移 Schema 用 `defineIndex`，禁止隐式索引。
- [ ] OceanBase 在 `oceanbase/table.ts` 声明行类型与原生 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;` DDL。仅[DAL 规范](./.agents/code/dal.md)的 Phase 1B 过渡期允许非 DAL、非 OceanBase 业务 PR 新增集合或只读视图先用 Mongo-only，改造完成后统一补齐。涉及 `oceanbase/` 或已适配 OceanBase 的仓储，双引擎必须编译通过、契约一致。
- [ ] OceanBase 托管索引与新增 Mongo 索引统一为 `fg_<table_short>_<purpose>[_vN]`（≤ 63 ASCII 字节）。存量无前缀的 Mongo 索引冻结，严禁在 `schema.ts` 新增 `deprecated: true` 永久墓碑。
- [ ] Mongo 启动同步仅异步增补，绝不自动删索引。删除或变更属性按两版本收缩，N 版移除旧声明及查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 新增统一清理迁移。复用 `createMongoIndexCleanupMigration` / `dropManagedMongoIndexIfExists` 精确匹配名称、键和选项，遵循 `MONGO_DEPRECATE_INDEX`，保留客户 DBA 自建及来源不明的索引。见[多库仓储架构](./.agents/design/common/dal/multi-db-repository-architecture.md)与[索引同步设计](./.agents/design/common/mongo-index-sync-strategy.md)。

## 行为验证

- [ ] 沿入口检查实际消费者的最终结果和副作用。例如写入异常时，同时核对客户端最终错误和计费次数。
- [ ] **兼容改动**按实际读写方向验证新旧版本组合，核对旧数据读入、修改、保存再读后未编辑字段仍保留。
- [ ] **优化**用相同输入对比改前与改后的结果和目标指标，如批量派发次数与参数分组。
- [ ] **修复或优化**在隔离环境逐个撤回可独立失效的关键改动。同一用例须因对应行为退化而失败，恢复后通过。编译错误、其他断言失败或替身自行完成操作均无效。
- [ ] **依赖浏览器的布局或交互**在真实页面按受影响的容器、视口、语言及触发方式实测尺寸、可见性或键盘可达性。独立组件的样式断言无法证明缩放画布内菜单未越界。

## 测试

- [ ] 开发与提交前从根目录运行 `pnpm test <测试文件或目录>`，覆盖受影响行为，避免重复用例。用户完成最终验收后才运行完整测试。
- [ ] 改动 TypeScript 测试或夹具时，另按[开发命令](./.agents/code/commands.md#测试)运行 `pnpm typecheck:test --diff`。
- [ ] 修改 `packages/*` 导出签名、跨包导入、`@fastgpt/dal` 引用或共享契约时，运行受影响应用的 `typecheck` 并核对 `pro` 引用。其中 `packages/*` 导出签名变更必须运行 `pnpm --filter @fastgpt/app typecheck`。
- [ ] 提交前必须通过 lint。[ESLint 规则](./eslint.config.mjs)均为强制规范，可静态约束的红线直接沉淀在 ESLint，禁止使用 `eslint-disable` 绕过。

使用公共 Mongo 初始化的套件默认在本机启动临时副本集。要复用专用测试副本集，在运行前设置 `FASTGPT_TEST_MONGODB_URI`。

单测优先放在所属 workspace 的 `test/`，根 `test/` 存放仓库级测试和共享初始化。编写单测见[单测规范](./.agents/skills/system/test-case/SKILL.md)。业务验收用例在 [.agents/test/](./.agents/test/)，按[用例编写](./.agents/skills/system/fastgpt-integration-test-case/SKILL.md)和[执行规则](./.agents/skills/system/fastgpt-integration-test-runner/SKILL.md)维护。

## 代码放在哪里

| 改动 | 位置 |
| --- | --- |
| 主应用页面、API 与应用侧服务 | `projects/app/src/`，其中 Next.js API 路由在 `pages/api/`，业务页面组件在 `pageComponents/` |
| 共享业务类型与 API 合约 | `packages/global/`，接口专用 Schema 和 OpenAPI Path 在 `packages/global/openapi/` |
| 服务端业务、MongoDB 模型、向量库与工作流执行 | `packages/service/`。Redis 数据访问在 `packages/dal/`，工作流定义与编辑工具在 `packages/workflow-core/` |
| 共享 UI 与翻译 | `packages/web/`。语言资源在 `i18n/`，支持的语言以 [LocaleList](./packages/global/common/i18n/type.ts) 为准 |
| CLI、SDK 与独立服务 | 官方 CLI 在 `cli/`，SDK 在 `sdk/`。代码沙箱在 `projects/code-sandbox/`，MCP 服务在 `projects/mcp_server/`，插件市场在 `projects/marketplace/`。外部插件见 [FastGPT-plugin](https://github.com/labring/fastgpt-plugin) |
| 商业版、产品文档与部署 | `pro/` 是 Git 子模块，文档站在 `document/`，Compose 模板、生成脚本和 Kubernetes 清单在 [deploy/](./deploy/) |

## 文档输出

设计与待办放在 [.agents/design/](./.agents/design/)，待办附在对应设计后。问题分析放在 [.agents/issue/](./.agents/issue/)。同一需求优先维护一份 UTF-8 文档，内容较多时按目录归档。仅在用户要求时编写总结报告。
