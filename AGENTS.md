# FastGPT 仓库协作指南

FastGPT 是使用 pnpm workspaces 的 AI Agent 构建平台。开发环境按根 [package.json](./package.json) 的 `engines.node` 和 `packageManager` 配置。启动、构建和测试入口见[开发命令](./.agents/code/commands.md)。

## 代码放在哪里

| 改动 | 位置 |
| --- | --- |
| 主应用页面、API 与应用侧服务 | `projects/app/src/`，其中 Next.js API 路由在 `pages/api/`，业务页面组件在 `pageComponents/` |
| 共享业务类型与 API 合约 | `packages/global/`，接口专用 Schema 和 OpenAPI Path 在 `packages/global/openapi/` |
| 服务端业务、MongoDB 模型、向量库与工作流执行 | `packages/service/`。Redis 数据访问在 `packages/dal/`，工作流定义与编辑工具在 `packages/workflow-core/` |
| 共享 UI 与翻译 | `packages/web/`。语言资源在 `i18n/`，支持的语言以 [LocaleList](./packages/global/common/i18n/type.ts) 为准 |
| CLI、SDK 与独立服务 | 官方 CLI 在 `cli/`，SDK 在 `sdk/`。代码沙箱在 `projects/code-sandbox/`，MCP 服务在 `projects/mcp_server/`，插件市场在 `projects/marketplace/`。外部插件见 [FastGPT-plugin](https://github.com/labring/fastgpt-plugin) |
| 商业版、产品文档与部署 | `pro/` 是 Git 子模块，文档站在 `document/`，Compose 模板、生成脚本和 Kubernetes 清单在 [deploy/](./deploy/) |

## 技术方案选型

涉及批量读写、级联删除、全量同步或重建时，先按[批量操作选型](./.agents/code/design-principles.md#批量操作选型)核算一次请求实际影响的记录数，明确哪些结果必须同时生效、中断后由谁继续。只传一个父资源 ID 也要检查下游规模。

制定或调整方案、修改代码或测试前，先读[代码规范](./.agents/code/syntax.md)、[工程设计原则](./.agents/code/design-principles.md)和下文适用的专项规范。结合相关[设计文档](./.agents/design/)、现行实现、实际调用方和测试确认改前行为，按以下优先级决策。

1. **优先复用项目已有方案**：仓库已有相同或成熟的实现、公共机制与测试夹具（见[工程设计原则 · 常用机制的首选方案](./.agents/code/design-principles.md#常用机制的首选方案)）时优先复用或对齐，避免重复造轮子或引入割裂实现（与现行规范冲突的历史写法除外）。
2. **参考行业标准做法**：项目内无合适方案时，优先采用业界公认的标准规范、协议或主流成熟实践，避免自行发明非标设计。
3. **多成熟方案组合或横向对比**：单一方案难以覆盖或存在多条主流路线时，基于多个成熟方案做组合或横向对比，说明取舍维度、利弊与适用边界后给出推荐。
4. **严格判断和分析用户自提方案**：当用户提出自有方案时，不盲从附和；严格分析其合理性、边界条件、维护成本、兼容性及与前三级方案的对比，存在明显缺陷或更优替代时主动指出并说明依据，确认后再推进。

## 开发约定

- **ESLint 即强制代码规范**：根目录 [eslint.config.mjs](./eslint.config.mjs) 中的规则与红线均为必须遵循的代码规范（能通过 ESLint 静态约束的红线直接沉淀在 ESLint，不在规范文档重复罗列）；禁止使用 `eslint-disable` 绕过红线，提交前必须通过 lint 检查。
- **代码与文档不一致时**，向用户列出代码位置、文档条款、两种做法对调用方或已发布数据的影响及建议，确认后再决定有分歧的部分。已有明确决定的，引用该决定。
- 影响行为的需求歧义或破坏性操作需向用户确认。**修改任何部署相关的 `.yml` 或 `.yaml` 文件前，必须获得用户明确确认。**
- 单次变更聚焦单一目标，不混入无关修复。跨层大型需求优先按「底层契约/DAL → 核心业务与迁移 → UI/SDK/文档」拆分提交。
- 对导出函数、核心业务函数、hook 和复杂工具优先用 `/** ... */` 说明职责和输入输出。在计费、权限、并发、重试等容易误解的分支旁用中文解释原因。
- 单一调用方的 helper 优先放在调用函数内部。跨函数复用、需独立导出测试或属于模块公共能力时放到模块级，并说明职责和边界。
- 修复问题（含 review 意见）按[根因修复规范](./.agents/code/root-cause-fix.md)先写清根因与不变量，在归属层修正，查全对称入口，清理失效代码和契约。

### 行为验证

编码前在方案中用具体场景说明触发入口、预期变化、必须保留的行为和最终观察结果的调用方。按实际影响明确权威状态源、DAL 边界、已发布版本的存量数据与 `pro` 滚动兼容窗口，以及[并发、取消与失败回滚](./.agents/code/syntax.md#状态闭环与安全边界)时的处理方式。重构也要验证原有行为。

- **主动找反例**。除正常路径外，至少验证一个从真实调用链可达、能暴露错误实现的相邻场景，如换一个入口、旧数据读后再保存、重试与完成交错。覆盖全部核心需求、原问题和关键风险，避免为相同结果重复写用例。
- **验证最终结果**。沿入口追到实际消费者，核对可见结果和不应发生的副作用。例如写入失败时，检查客户端收到的最终错误和计费次数。兼容改动按实际读写方向验证新旧版本组合，优化类在相同输入下对比目标指标，如批量处理前后的实际请求次数。
- **验证断言有效**。修复或优化时，在隔离环境逐个撤回可独立失效的关键改动，确认同一用例因对应行为退化而失败，恢复后通过。整批回退后编译失败或其他断言失败，不能证明该用例有效。例如断开下载按钮后，替身若仍会自行下载，就要修正测试。
- **验证真实界面**。布局或交互依赖浏览器时，在实际页面按受影响的容器、视口、语言和触发方式操作，核对实际尺寸、可见性或键盘可达性。独立组件的样式断言无法证明缩放画布内的菜单没有越界。

推送前用实际 diff 复核上述场景，补验实现中新出现的分支和受影响的调用方。创建或更新 PR 时按 [create-pr 的推送前验证](./.agents/skills/system/create-pr/SKILL.md#推送前验证)执行。

## 按改动查规范

- **API 路由**按 [API 开发规范](./.agents/skills/system/api-development/SKILL.md) 同步合约与 OpenAPI。外部请求的 body、query、params 用 `parseApiInput` 校验。普通业务响应、数据库记录和模型输出用对应的 `Schema.parse`。无入参或无业务返回值时省略相应的占位 Schema。
- **DAL 仓储与事务**：新增或修改 `packages/dal/db/**`、`pro/admin/src/dal/**`，或在 Service/编排层开启事务、注入仓储时，按 [DAL 设计规范](./.agents/code/dal.md) 执行：先对照其「核心不变量」（边界归一、决策原子、事务体可重放、存储语义显式、生命周期闭环）判断改动触及哪几条，再用「评审速查清单」自查；编写或修改 OceanBase 仓储、DDL 与迁移时同步遵循 [OceanBase 编码与架构规范](./.agents/code/oceanbase.md)（严禁平行 `helpers.ts` 与重复造轮子）；存量迁移另按 [multi-db-repo-refactor](./.agents/skills/system/multi-db-repo-refactor/SKILL.md) 保持 1:1 行为等价。错误分类见[请求入参错误设计](./.agents/design/api/zod-request-parse-error-handling.md)。
- **历史兼容、跨仓与升级**：修改持久化结构、配置默认值、公开 API/SDK 或跨主仓/`pro` 共享能力时，核对已发布版本存量数据、滚动升级/回滚窗口及 `pro` 调用方兼容，并在设计文档或 PR 描述中写明兼容影响与升级动作（升级文档与部署模板由版本发布时统一更新，普通 PR 无需修改）；涉及 Zod 枚举或判别联合变更时按[历史兼容规范](./.agents/code/syntax.md#zod-枚举变更与历史兼容)处理，新增或修改自动升级任务时遵循[系统迁移规范](./.agents/skills/system/system-migration-development/SKILL.md)。
- **跨实例调用**按[分层架构](./.agents/code/syntax.md#分层架构)组织：实例业务层不引入其他实例，所需能力由上层以函数参数注入。
- **CI** 修改 GitHub Actions workflow 时按[双轨同步规则](./.agents/skills/system/ci-workflow-sync/SKILL.md)核对 Forgejo 对应项。

### 数据库与索引规范

- **新建/迁移 DAL 集合与表**：MongoDB 集合统一使用 `@fastgpt/dal/db/mongo/collection` 的 `defineMongoCollection`（接收原生 `Schema` 与 `indexes`），OceanBase 表在 `oceanbase/table.ts` 声明行类型与原生 `CREATE TABLE IF NOT EXISTS ... DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;` DDL；未迁出的存量旧 Schema 仍使用 `defineIndex`（隐式索引由 ESLint 拦截）。**Phase 1B 过渡期放宽非 DAL 任务**：全量 OceanBase 改造收口前，非 DAL/非 OceanBase 业务 PR 新增集合或只读视图可先以 Mongo-only 形态落地（不强制同步补齐 `oceanbase/`、DDL 注册、建表迁移或修改 `PENDING_OCEANBASE_REPOS`），待全量 OceanBase 改造完成后统一补齐；若 PR 主动引入/修改 `oceanbase/`，或修改**已适配 OceanBase 的存量仓储**，仍须保持双引擎实现编译通过与契约一致。
- **命名与零墓碑原则**：所有 OceanBase 托管索引与所有**新增** Mongo 索引统一命名为 `fg_<table_short>_<purpose>[_vN]`（<= 63 ASCII 字节）；存量未带前缀的 Mongo 索引原地冻结不强改名；严禁在 `schema.ts` 中新增 `deprecated: true` 永久墓碑。
- **Expand-Contract 删除与属性变更**：启动期 Mongo 同步仅做异步只增补建，绝不自动删除索引；删除索引遵循两版本收缩（N 版移除声明与查询依赖，N+1 版在 `projects/app/src/migration/tasks/<version>/<YYYYMMDD>_cleanup_mongo_indexes/` 新增统一清理迁移任务，复用 `createMongoIndexCleanupMigration` / `dropManagedMongoIndexIfExists` 按名/键/选项精确清理并遵循 `MONGO_DEPRECATE_INDEX`），保留客户 DBA 自建与来源不明索引。详见[多库仓储架构](./.agents/design/common/dal/multi-db-repository-architecture.md)与[索引同步设计](./.agents/design/common/mongo-index-sync-strategy.md)。

## 测试

- 开发与提交前在根目录执行 `pnpm test <测试文件或目录>`，覆盖改动及受影响行为。改动 TypeScript 测试或夹具时另按[开发命令](./.agents/code/commands.md#测试)运行 `pnpm typecheck:test --diff`。用户完成最终验收后才运行完整测试。
- 修改 `packages/*` 导出签名、跨包导入、`@fastgpt/dal` 引用或共享契约时，运行受影响应用的 `typecheck`（如 `pnpm --filter @fastgpt/app typecheck`）。按[契约兼容与跨仓联动](./.agents/code/syntax.md#契约兼容与跨仓联动)核对包的 `exports` 子路径和主仓、`pro/`、`sdk/` 消费方。
- 使用公共 Mongo 初始化的套件默认在本机启动临时副本集。要复用专用测试副本集，在运行前设置 `FASTGPT_TEST_MONGODB_URI`。
- 单测优先放在所属 workspace 的 `test/`，根 `test/` 存放仓库级测试和共享初始化。编写单测见[单测规范](./.agents/skills/system/test-case/SKILL.md)。业务验收用例在 [.agents/test/](./.agents/test/)，按[用例编写](./.agents/skills/system/fastgpt-integration-test-case/SKILL.md)和[执行规则](./.agents/skills/system/fastgpt-integration-test-runner/SKILL.md)维护。

## 文档输出

设计与待办放在 [.agents/design/](./.agents/design/)，待办附在对应设计后。问题分析放在 [.agents/issue/](./.agents/issue/)。同一需求优先维护一份 UTF-8 文档，内容较多时按目录归档。仅在用户要求时编写总结报告。
