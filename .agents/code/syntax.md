# 代码规范

## 代码自查清单

逐项核对本轮改动的代码与测试，沿调用链检查所有适用章节。正文和 [ESLint](../../eslint.config.mjs) 的强制规则均须遵守。存量代码随相关改动渐进对齐，不借机重构无关模块。

- [ ] **导入**　追到定义文件，核对[依赖方向与实例边界](#分层架构)，排除[转导](#禁止-re-export)和未公开包路径。
- [ ] **复用**　新增 helper、Hook、Schema、常量映射或测试夹具前检索同类实现，按[工程设计原则](./design-principles.md#3-复用优先自研限定在差异点)优先复用。
- [ ] **导出**　逐个找到新增导出的实际业务调用方，仅被自身测试引用不算。
- [ ] **函数**　独立参数不超过 2 个，按[写法惯例](#写法惯例)核对 helper 归属、职责说明及关键分支注释。
- [ ] **输入**　沿外部数据进入业务的路径核对[运行时校验](#类型守卫与-unknown-收窄)，实现与测试均不得强转绕过 `unknown`。

| 本轮触及 | 检查动作与通过依据 |
| --- | --- |
| API 或共享类型 | 对照[契约](#契约类型与兼容)和 [OpenAPI](#zod-schema-与-openapi-风格)，确认调用方与服务端复用同一来源 |
| 公开字段、包导入或导出 | 查[主仓、Pro 和 SDK 消费方](#契约兼容与跨仓联动)，验证[声明与类型检查](#typescript-编译性能与-composite-规范) |
| 存量数据或局部写入 | 对照[增量更新语义](#空值缺省与增量更新语义)，检查缺省值、清空与零值。枚举或判别联合另查[历史兼容](#zod-枚举变更与历史兼容) |
| 异步、重试或资源分配 | 验证[失败、取消和结果未知](#状态闭环与安全边界)时调用方能收到正确结果，重放不重复生效、资源能释放 |
| 出入参、权限或关键操作 | 逐个资源核对[权限、凭据和输入边界](#权限凭据与输入安全)，按规定在编码前确认审计范围 |
| 服务端错误或日志 | 按[错误分类与统一日志](#错误分类与统一日志)检查异常分类与脱敏，禁用 `console.*` |
| 持久化、批量处理或 S3 | 排除 DAL 边界外直接使用 Model 或数据库驱动。查[事务、投影、分页及批次](#数据库与持久化访问)，验证中断恢复和提交后副作用 |
| 集合、表或索引 | 核对索引显式声明、命名和退役时序。按 [DAL 提交边界](./dal.md#pr-分工) 核对普通 PR 与 OceanBase 适配 PR 的改动和验证范围 |
| 页面与交互 | 按[前端组件规范](#前端组件规范)在实际页面验证键盘操作、焦点和文本截断 |
| 用户可见文案 | 核对 [i18n](#i18n-与翻译规范) 静态注册、全语言资源和品牌变量 |

## 模块边界与目录分层

FastGPT 服务端采用分层架构，借鉴洋葱架构（Onion Architecture）的依赖倒置原则。实例业务层通过 DAL 公开的仓储契约和 Token 访问数据，具体数据库实现封装在 DAL 内。下层不依赖上层，同层实例互不引用，跨实例协作所需的操作函数由上层注入。

### 分层架构

「实例」指拥有独立持久化 Schema 的业务对象（如 App、AppVersion、Dataset、Chat）；没有独立 Schema、只为拆分文件而建的子目录与上级属于同一实例。

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 1. 共享原子层 | `packages/global/core/<域>/type.ts`、`constants.ts` | 前后端共享的类型、常量与业务 Zod Schema（browser-safe） |
| 2. 领域仓储层（DAL） | `packages/dal/db/repos/<域>/**`（存量过渡：`schema.ts`、`entity.ts`） | 单表/子域持久化契约、方言实现、归一化读写与索引声明 |
| 3. 实例业务层 | `packages/service/core/<域>/service.ts`、`utils.ts` | 承载本实例业务规则；`utils.ts` 为无副作用纯函数 |
| 4. 业务编排层 | `orchestration.ts`（单应用私有放 `projects/*/src/service/<域>/`） | 组合多个实例业务层、开启事务并注入依赖；单实例用例不创建 |
| 5. API 层 | `projects/*/src/pages/api/**`，契约在 `packages/global/openapi/**` | 鉴权、入参校验与出参组装，调用编排层或单个实例业务层 |

分层与文件纯度约束：

- **单向依赖**：只能向下依赖，禁止反向依赖上层；原子层与实例业务层禁止 import 其他实例的 `schema.ts`、`entity.ts`、`service.ts`。
- 实例业务层不引入其他实例。需要跨实例协作时，由上层[注入操作函数](#跨实例依赖通过函数注入)，不传其他实例的模块对象、Model 或整个 service。使用方在本实例用 `type` 声明最小函数契约，禁用 `typeof` 引用其他实例实现。单实例用例由 API 层直接调实例业务层，不新增纯透传编排函数。
- **鉴权与事务归属**：`auth.ts` 仅由 API 层或编排层入口调用，实例业务层接收已确认的 `teamId`、`tmbId` 等可信参数；事务由发起组合的层通过 `runInTransaction` 开启并逐层显式传入 `tx?: DbSession`（见[数据写操作支持可选 `tx?: DbSession` 显式事务参数](#数据写操作支持可选-tx-dbsession-显式事务参数)）。
- **包与持久化隔离**：`global/core/` 严禁声明物理表名/集合名，实体 ID 统一用 `@fastgpt/global/common/string/entityId`；除 `**/mongo/**`、`**/oceanbase/**` 与 `packages/dal/db/**` 外，业务与 API 代码严禁直接引用数据库驱动或裸 `MongoXxx` Model。
- **文件职责纯度**：`type.ts` 仅放类型声明与对应 Zod Schema，不塞入业务解析或通用工具函数；`utils.ts` 纯函数禁止原地修改（mutate）调用方传入的对象或数组；仅用于单次迁移的过渡 Schema 留在迁移目录，不污染 `packages/global`；不新增 `controller.ts`（存量按职责渐进迁入上述各层）。

### 目录结构

按业务域 → 子功能 → 固定文件组织，子功能目录不超过 **3 层**嵌套；同子域紧密关联的多张子表 Schema 合并置于同一 `mongo/schema.ts` 与 `oceanbase/table.ts`。

```
packages/
├── global/core/              # 共享原子层：类型、常量、业务 Schema（browser-safe）
│   └── app/
│       ├── type.ts           # 顶层聚合类型与 Schema
│       ├── constants.ts
│       └── version/type.ts
│
├── dal/db/repos/             # 纯服务端持久化与仓储边界（Pro 表位于 pro/admin/src/dal/db/repos/）
│   └── app/
│       ├── repo.type.ts      # 【公开导出】仓储契约 type、严进 Write / 宽出 Read Schema 及 .pick() 窄 DTO
│       ├── repo.ts           # 【公开导出】defineRepoToken 导出 AppRepoToken（模块加载期零副作用）
│       ├── mongo/            # 【包内私有，package.json exports 不暴露】
│       │   ├── schema.ts     # 原生 new Schema + defineMongoCollection（含集合名与索引）
│       │   └── repo.ts       # extends MongoRepositoryBase，封闭 .lean() / ObjectId / 租户过滤，出口走 parseRow/parseList
│       └── oceanbase/        # 【包内私有，package.json exports 不暴露】
│           ├── table.ts      # 行类型、表名常量与原生 CREATE TABLE DDL（utf8mb4_bin + fg_ 索引）
│           └── repo.ts       # extends OceanBaseRepositoryBase，implements AppRepository
│
└── service/core/             # 后端业务逻辑与编排（新代码消费 @fastgpt/dal 公开 Token 与 repo.type）
    └── app/
        ├── service.ts        # AppService 类（构造函数 deps 注入仓储与协同函数）+ 导出单例
        ├── orchestration.ts  # 跨实例编排（如有）
        ├── auth.ts           # 资源鉴权（如有）
        └── utils.ts          # 无副作用纯函数工具
```

> 架构设计详见 [多数据库适配与领域仓储重构设计](../design/common/dal/multi-db-repository-architecture.md)。新增与重构持久化模块一律采用上述领域仓储结构（日志类仓储未配置 `logWriteUrl` 时透明回退复用主池）。

```typescript
// packages/dal/db/repos/app/repo.ts —— 注册方言工厂，模块加载期零副作用
export const AppRepoToken = defineRepoToken<AppRepository>('AppRepository', {
  mongo: (runtime) => new MongoAppRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppRepository(runtime)
});

// service.ts —— 构造函数依赖注入（单测直接 new AppService({ appRepo: mockRepo }) 零 vi.mock 隔离）
export type AppServiceDeps = {
  appRepo?: AppRepository;
  versionRepo?: AppVersionRepository;
};

export class AppService {
  private readonly appRepo: AppRepository;
  private readonly versionRepo: AppVersionRepository;

  constructor(deps: AppServiceDeps = {}) {
    this.appRepo = deps.appRepo ?? injectRepo(AppRepoToken);
    this.versionRepo = deps.versionRepo ?? injectRepo(AppVersionRepoToken);
  }

  async findAppById(appId: string, teamId: string) {
    return this.appRepo.findActiveById({ appId, teamId });
  }
}

export const appService = new AppService();
```

### 跨实例依赖通过函数注入

```typescript
// ❌ 不好的实践：App 实例业务层直接引入 Chat、AppVersion 实例
import { deleteChatsByAppId } from '../chat/service';
import { MongoAppVersion } from './version/schema';

export const deleteApp = async (appId: string, tx?: DbSession) => {
  await deleteChatsByAppId({ appId, tx });
  await MongoAppVersion.deleteMany({ appId });
  await deleteAppById(appId, tx);
};

// ✅ 好的实践
// app/service.ts —— 实例业务层：在本实例声明所需的函数契约，由上层注入
type CleanupAppRelationsFn = (params: { appId: string; tx: DbSession }) => Promise<void>;

export const deleteApp = async (props: {
  appId: string;
  tx: DbSession;
  cleanupRelations: CleanupAppRelationsFn[];
}) => {
  const { appId, tx, cleanupRelations } = props;

  // 1. 先清理关联数据，再删除 App 本身，避免残留孤儿数据。
  for (const cleanup of cleanupRelations) {
    await cleanup({ appId, tx });
  }

  // 2. 删除 App 主记录。
  await deleteAppById({ appId, tx });
};

// app/orchestration.ts —— 业务编排层：组合多个实例业务层，开启事务并注入依赖
export const deleteAppWithRelations = (appId: string) =>
  runInTransaction((tx) =>
    deleteApp({
      appId,
      tx,
      cleanupRelations: [deleteChatsByAppId, deleteVersionsByAppId]
    })
  );

// pages/api/core/app/del.ts —— API 层：鉴权、校验入参后调用编排层
const { appId } = parseApiInput({ req, querySchema: DeleteAppQuerySchema }).query;
await authApp({ req, appId, per: OwnerPermissionVal });
await deleteAppWithRelations(appId);
```

注入函数同时是测试接缝：实例业务层单测直接传入 fake 函数，无需 mock 其他实例模块。

### 禁止 re-export

只有定义模块能导出成员，使用方从该模块直接导入。禁止转导其他模块的成员，包括目录聚合、缩短路径及兼容旧路径。`index.ts` 只能导出本文件定义。移动定义时更新全部 import，确认旧路径无引用后删除旧文件。

```typescript
// ❌ 不好的实践：通过目录入口转导其他模块
export { createLLMResponse } from './createLLMResponse';
export type { LLMResponse } from './type';
export * from './constants';

// ✅ 好的实践：使用方直接引用成员的定义模块
import { createLLMResponse } from '@fastgpt/service/core/ai/llm/createLLMResponse';
import type { LLMResponse } from '@fastgpt/global/core/ai/llm/type';
```

## 契约、类型与兼容

### 类型声明与契约单一来源

- **Zod Schema 同时承担校验与类型，并跨层直接复用**：用 `z.infer` 从 Schema 推导类型；前端 API 客户端、服务层、CLI 与测试直接复用已导出的共享 Schema、`z.infer` 类型与公共校验器，禁止手写同构类型、重复枚举映射或重命名 alias（`export const A = B`）。仅当表单内部状态与传输契约确实不同构时，才独立定义表单类型。
- **区分 `z.input` 与 `z.infer`**：含 `transform`、`default`、`catch` 或容错数值转换的 Schema，输入与输出类型不同。调用方入参、客户端请求参数用 `z.input<typeof Schema>`，解析后的结果用 `z.infer<typeof Schema>`；不手写目标类型，也不用 `as any` 把两者桥接起来。

```typescript
// ❌ 不好的实践：重复手写与 Schema 同构的传输类型
type MessageParam = {
  role: 'user' | 'assistant';
  content: string;
};
const MessageParamSchema = z.object({ role: z.enum(['user', 'assistant']), content: z.string() });

// ✅ 好的实践：Schema 单一来源推导类型，客户端与服务端直接复用
export const MessageParamSchema = z.discriminatedUnion('role', [...]);
export type MessageParam = z.infer<typeof MessageParamSchema>;
```

### 类型守卫与 `unknown` 收窄

- **边界值先校验再收窄**：外部输入、JSON/文件载荷、上游 HTTP 2xx 业务载荷与 `catch` 捕获的 `unknown`，统一通过 Zod Schema 或 `is` 类型守卫收窄，**禁止用类型断言绕过运行时校验**（测试同理：用真实工厂或窄契约替身，不将残缺对象强转为完整上下文）。实体 ID 同样在边界校验并规范化：外部入参用 `createEntityIdSchema` / `EntityIdStringSchema` 校验并统一为小写 hex；`normalizeEntityId` 不做校验（非法值原样返回），只用于已确认合法的 ID。后续的比较、去重、`Map` key、缓存键、权限比对、置顶与排除都使用规范化后的值，与数据库等值语义保持一致。
- **读取 `unknown` 对象属性用 `in` 检查存在性**：对象判非空后以 `'code' in err` 或 `Object.hasOwn` 判定，不靠 `as { code?: string }` 扩充形状，避免 `null` 或非对象抛出新异常。
- **禁止半截类型守卫**：守卫声明的目标类型所依赖的所有字段都须经过验证，不能仅查单个判别字段（如 `role`）即断言为完整复杂类型。

```typescript
// ❌ 不好的实践：直接断言 unknown 或只查单个字段断言全类型
const statusText = (error as { statusText?: string }).statusText;
const payload = JSON.parse(raw) as ConfigPayload;

// ✅ 好的实践：存在性检查收窄错误对象，复杂载荷走 Zod Schema
const getStatusText = (error: unknown): string | undefined => {
  if (typeof error === 'object' && error !== null && 'statusText' in error) {
    return typeof error.statusText === 'string' ? error.statusText : undefined;
  }
  return undefined;
};

const isValidNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
```

### 空值、缺省与增量更新语义

- **区分写入 Patch 三态与存储/读侧两态**：
  - **写入 / Patch 入口保持三态**：严格区分 `undefined`（未传/上游缺失，保留原值或模板默认值）、`null`（显式清空）与有效零值（`0`、`false`、`''`）。
  - **存储 / 读侧允许两态**：在 OceanBase 全新私有化部署边界（见 [OceanBase 规范](./oceanbase.md#0-mongodb-改动范围与双引擎契约) §0.3/§3.3）下，持久化存储与读出口允许将缺失（`undefined`）与显式空值（`null`）归并为同一两态空值（仍须与有效零值区分），严禁为区分 `undefined` 与 `null` 在 OceanBase 表新增三态哨兵列（由 `fastgpt/no-ob-null-sentinel-columns` 守卫）。
- **保留有效零值的空值合并**：有效业务值可为 `0`/`false`/`''` 时，禁止 `!value` 判空并用 `??` 替代 `||` 取默认值；需同时判 `null` 与 `undefined` 时显式写成 `value === null || value === undefined`。
- **只写回用户修改的内容**：外部目录导入、配置解析或局部保存（patch）时，禁止将上游缺失值强转为 `0` 或 `''` 覆盖既有有效配置与模板默认值。保存只提交本次实际修改的字段，不把整份对象、整张表单或旧列表数据一并回传；读取或展示阶段产生的兜底值（`.catch()`、`.default()`、归一化或预览回退）只用于展示和运行，未被修改的字段按原值保留，不得写回持久化。

```typescript
// ❌ 不好的实践：!value 与 || 误覆盖有效零值 0、''
if (!maxInputTokens) return tier;
const version = lastVersion?.version || 0;

// ✅ 好的实践：显式空值判断与 ?? 保留有效零值
if (maxInputTokens === null || maxInputTokens === undefined) return tier;
const version = (lastVersion?.version ?? -1) + 1;
```

### Zod Schema 与 OpenAPI 风格

外部请求的 body、query、params 用 `parseApiInput` 校验。业务响应、数据库记录和模型输出用对应的 `Schema.parse`。Zod Schema 同时用于运行时校验、类型推导和 OpenAPI 生成。

- **业务结构归属业务目录**：通用结构放在 `packages/global/core/**/type.ts` 等业务归属目录；`packages/global/openapi/**` 只声明接口 query/body/response/path、接口专用兼容 wrapper（须在旁注释原因）与文档元信息，不复制通用业务类型。
- **优先复用并就地补 `meta`**：OpenAPI schema 直接复用业务 schema；通用字段说明写在业务 schema 的 `meta`，单接口视角说明用 `SomeSchema.shape.field.meta(...)` 补充；每个对外字段补齐 `description`，关键入参与返回值补 `example`。
- 无 query/body/params 时不建 `z.object({})`，不调 `parseApiInput`。无业务返回值时不建 `z.undefined()`、`z.null()` 或空对象 Schema，handler 直接返回 `undefined`，由中间件包装成 `data: null`。响应 Schema 默认只声明业务 `data`，仅路由直接返回 `code`、`statusText` 时才声明这些信封字段。
- **容错数值与布尔**：API 入参、客户端传输结构与配置字段优先用 `@fastgpt/global/common/zod` 的 `BoolSchema`、`NumSchema`、`IntSchema`；普通数值用 `NumSchema`，非负整数/数量/分页用 `IntSchema`，布尔用 `BoolSchema`（仅明确拒绝字符串形态时保留 `z.number()` / `z.boolean()`）。仅客户端使用的 API 也须按客户端实际传参形态定义 schema。
- 废弃字段按[契约兼容与跨仓联动](#契约兼容与跨仓联动)用 Schema 元信息标记，不能只写 `@deprecated` 或文案。通用能力被业务复用时挂通用与业务双 tag，业务私有接口只挂业务 tag。仅实际开放接口加 apikey tag。

```typescript
import { BoolSchema, IntSchema, NumSchema } from '@fastgpt/global/common/zod';

export const UpdateConfigSchema = z.object({
  enabled: BoolSchema.meta({ description: '是否启用' }),
  limit: IntSchema.optional().meta({ description: '最大数量' }),
  temperature: NumSchema.optional().meta({ description: '温度参数' }),
  teamTags: z.array(z.string()).optional().meta({
    description: '旧版团队标签',
    deprecated: true
  })
});
```

### 契约兼容与跨仓联动

- **不使用 `.strict()`**：新增 Schema 一律使用默认的 `z.object`（未知字段自动剔除），不使用 `.strict()` 或 `z.strictObject`。新版服务端、`pro` 或客户端增加字段是滚动升级的常态，`.strict()` 会让旧版本直接解析失败。存量 `.strict()` 在修改相关 Schema 时移除，不批量改造。
- **已发布字段只弃用不删除**：已发布版本（以 `document/content/self-host/upgrading/` 的发布状态为准）的 API、OpenAPI、SDK 或持久化 Schema 字段，不得直接删除、重命名或改变类型；用 `.meta({ deprecated: true })` 标记弃用并保留读取兼容，替代字段与旧字段并存，在后续版本经迁移确认无消费者后再移除。仍在开发中、未发布的字段可以直接调整。
- **读宽写严与迁移窗口保护**：写入 Schema 的约束（整数、必填、长度、新增枚举值等）不得直接复用为列表、详情或历史数据的读取 Schema；读取侧单独派生宽松 Schema，容忍历史 `null`、缺省或旧字段（在读取归一化边界兜底，避免单条旧记录阻断整页列表），新写入保持严格校验。回填迁移完成前，常规表单编辑与导入导出不得静默覆盖待回填字段。
- 修改 `packages/*` 公开签名、共享契约、错误信封、工作流运行时字段或 OpenAPI Schema 时，必须同步检索主仓、`pro/` 与 `sdk/` 全部消费方。即使 gitlink 未变，也须查对应提交的 `pro` 代码，不能以未初始化的空目录判定无引用。
- 引用 workspace 包子路径时，目标包声明了 `package.json` 的 `exports`（如 `@fastgpt/dal`、`@fastgpt/workflow-core`）则只能使用公开入口，未声明时按模块边界与类型检查验证。

### Zod 枚举变更与历史兼容

- **按边界语义选用 `@fastgpt/global/common/zod/enum` 的 5 个原语**（裸写法与 `strictEnum` 内联 `reason` 已由 ESLint 拦截）：
  - **`fallbackEnum(Enum, fallback?)`**：读路径 / 持久化 / 响应 / 配置的必有值字符串枚举首选。不传 `fallback` 时默认在 Schema 输出层扩展 `'unknown'` 并 `.catch('unknown')`；仅在无副作用的安全默认值（如 `'auto'`、`'offline'`、`'desc'`）才显式传 `fallback`。禁止用 `.default()` 替代 `.catch()`（`.default()` 仅处理 `undefined`，无法兜底历史非法值）。
  - **`fallbackNumericEnum(NumEnum, fallback)`**：确需必有数值的数字枚举使用，显式传入安全数字枚举成员；严禁将数字枚举回退为字符串 `'unknown'`。
  - **`optionalFallbackEnum(Enum)`**：可选/可降级字段（含字符串枚举、数字枚举、查询筛选参数、前端本地缓存），缺失值与无法识别的旧值统一回退为 `undefined`，避免缺失值被虚构为 `'unknown'`；若必有值原语需要可选语义，应在外层再调 `.optional()`（`fallbackEnum(E).optional()`）。
  - **`requiredFallbackEnum(Enum, fallback?)`**：必填但需兼容未知旧字符串的字段，缺失/`null`/空串/非字符串仍校验失败（保留 OpenAPI `required: true` 与合法 `enum` 列表），仅对非空未知字符串降级。
  - **`strictEnum(Enum, { reason })`**：仅用于不可静默降级的架构或安全边界——写路径变更/权限/计费入参（配合 `parseApiInput` 返回 400）、`z.discriminatedUnion` 判别键、底层协议强校验、启动期 ENV 强校验。
- **保持高频核心 TS `enum` 纯净，在读边界派生兜底并在业务入口收窄**：不要为兼容旧值直接向高频核心 TS `enum`（如工作流节点/应用类型等）塞入 `'unknown'` 成员污染内部引擎与字典映射表；通过 `fallbackEnum` 在读边界产出 `E | 'unknown'` 或 `E | undefined`，由 TypeScript 强制业务消费入口先显式处理未知分支，收窄为纯净 `E` 后再传入核心逻辑。
- **单一可信源、读写分离与业务显式处理**：跨文件复用的业务枚举应在所属域集中定义共享 Read Schema（兜底）与按需 Write Schema（`strictEnum`），不因兼容历史读取放宽写路径约束。业务侧严禁将未知值映射为“确认”“管理员”“放行”等有效业务动作：展示/列表保留同条记录其余可读内容并禁用依赖类型的操作；统计/图表/导出归入未知分组或统一口径过滤；权限/计费/执行引擎一律 fail-closed。
- **特殊结构兜底位置与回归验证**：`.catch()` 放在最小字段或子结构上，避免单点脏值炸穿整条记录或整页列表；`z.discriminatedUnion` 判别键保持 `strictEnum`，历史不兼容分支在 union 整体或外层数组容错过滤；`z.record(keyEnum, value)` 不直接对键枚举加 `.catch()`（防多未知键覆盖），改用 `z.partialRecord` 并在外层清洗。回归验证须同时覆盖合法值原语义、旧/未知值降级及业务兜底分支。
- **跨层收敛约定（命名、双端读边界、筛选两分法与薄 UI）**：新增枚举契约统一命名为 `*WriteSchema` / `*ReadSchema`（禁止新造 `*StrictSchema` 变体）；凡响应体含 `*ReadSchema` 枚举的接口，客户端须在 `projects/app/src/web/**/api.ts` 通过 `@/web/common/api/readBoundary`（或同类读边界函数）归一化，避免旧前端直连新服务端失效；查询筛选入参默认用 `strictEnum`（尤其多值数组、审计/导出/计费筛选），禁止在数组内静默丢弃未知项或放宽为全量；枚举到文案/徽标映射收敛为领域单处纯函数，避免在多 TSX 组件复制 `=== UNKNOWN_ENUM_VALUE` 分支。

```typescript
import {
  fallbackEnum,
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum,
  UNKNOWN_ENUM_VALUE
} from '@fastgpt/global/common/zod/enum';

// 1. 历史可选动作统一降级为 undefined，保留消息正文但不恢复未知交互动作。
const PersistedActionSchema = optionalFallbackEnum(['confirm', 'revise', 'cancel']);

// 2. 读路径必有值枚举：保持源 TS enum 纯净，出口派生 `StatusEnum | 'unknown'`，入口显式收窄。
const StoredStatusReadSchema = fallbackEnum(StatusEnum);
const status = StoredStatusReadSchema.parse(rawStatus);
if (status === UNKNOWN_ENUM_VALUE) {
  renderUnknownStatusBadge();
} else {
  handleRecognizedStatus(status);
}

// 3. 必填但兼容未知旧字符串（OpenAPI 仍保持 required: true 与合法 enum 列表）。
const RequiredStatusCompatSchema = requiredFallbackEnum(StatusEnum);

// 4. 写路径变更/权限/计费或 discriminatedUnion 判别键：显式声明 strictEnum 拒绝非法值。
const CreatePlanLevelWriteSchema = strictEnum(StandardSubLevelEnum, {
  reason: '创建付费套餐写操作入参，拒绝非法等级并由 parseApiInput 返回 400'
});
```

## 写法惯例

### 局部表达惯例

- 单一调用方的 helper 优先放在调用函数内部。跨函数复用、需独立导出测试或属于模块公共能力时放到模块级，并说明职责和边界。
- **可选链调用回调**：用 `onProgress?.({ phase: 'creatingContainer' })` 取代 `if (onProgress) onProgress(...)`。
- **IIFE 取代可变 `let` + `if/else` 赋值**：条件计算单一值时用 `const value = (() => { ... })();` 保持不可变绑定。
- **解构重命名**：多来源同名字段在解构时直接重命名（如 `const { usage: guidanceUsage } = ...;`），避免 `r1` / `r2` 临时变量。

### 按处理步骤分段，使用空行和注释说明流程

导出函数、核心业务函数、Hook 和复杂工具优先用 `/** ... */` 说明职责与输入输出。多步骤业务函数按职责分段，步骤间留一个空行，步骤内紧密语句保持相邻。

- 每个主要步骤前加简短中文注释说明职责或关键约定，顺序明确的长流程可用 `// 1. ...`、`// 2. ...` 标注，调整流程时同步更新编号；简单自解释代码不强行注释，避免复述语句的无效注释。
- 在计费、权限、并发、重试、事务提交、回滚和资源清理等易误解分支旁用中文说明顺序和原因（如提交成功前保留旧资源），不重复函数说明。

```typescript
// 1. 读取索引快照，保留版本以便提交时检查并发修改。
const snapshot = await readIndexSnapshot(dataId);

// 2. 计算需要替换的索引，未变化的向量继续复用。
const patch = buildIndexPatch(snapshot);

// 3. 写入会回填新 ID，必须提前保存待清理的旧 ID。
const oldVectorIds = getReplacedVectorIds(patch);
await insertVectorsForPatch(patch);

// 4. 校验快照并提交；提交成功前保留旧向量，供失败重试使用。
await commitIndexPatch({ snapshot, patch });

// 5. 提交成功后再清理被替换的旧向量。
await cleanupReplacedVectors(oldVectorIds);
```

## 状态闭环与安全边界

### 异步控制、异常传播与清理

- **隔离在途异步响应**：流式输出、保存后重拉、切换应用/会话等并发场景，须通过请求序号、`AbortController` 或版本标识校验响应归属，防止陈旧响应覆盖新状态或误推进分页游标。请求的来源、目标 ID 与版本随当次请求传递，响应处理不读取期间可能被改写的共享 ref；loading 与互斥锁在 `finally` 中释放，且只由当前持有者（请求序号或令牌仍匹配）释放，避免旧请求结束时解除新请求的保护；不等待可能被后续请求取代而永不结束的 Promise（如 ahooks `runAsync`）；乐观插入的本地项只在渲染层与服务端结果合并，不参与服务端分页游标与总数。同一份流式数据的实时展示与最终结果使用同一个解析函数，已确认的判定不被后续分块改写。
- **不丢失异常，不让清理覆写主结果**：独立后台异步任务不得只写 `void promise`，必须 `.catch(onError)` 接住 rejection；Node Stream 与 `pipeline` 在消费前绑定 `error` 监听避免未处理事件击穿进程；`finally` 与非关键清理（如删临时目录、关辅助连接）统一用 `.catch(() => {})` 或独立 `try/catch` 隔离，防止清理异常中断主流程或覆盖已提交结果。
- **结果未知时保留未知状态**：超时、连接中断、验签失败或提交应答丢失只说明结果未知，不能直接报告失败或触发回滚、补偿；先查询权威状态确认终态，无法确认时向上暴露「结果未知」（数据库事务提交结果未知由 DAL 抛出 `DbTransactionOutcomeUnknownError`，不得吞掉或改判失败）。外部查询同样区分三态：支付查单异常不等于未支付，多渠道查询时一个渠道的「未支付」也不能覆盖另一渠道的异常，不得据此关单、退券或回收资源。
- **自动重试必须重放安全**：只对确认未生效或可安全重放的操作自动重试，通过幂等键、版本号或 compare-and-set 保证重放不重复生效；数据库事务冲突重试交由 `runInTransaction`，事务回调内不嵌套 `retryFn`，回调本身须可重放（见 [DAL 规范 · 事务体可重放](./dal.md#42-事务体可重放i3)）。一次性凭据（下载票据、验证码）、扣费与无幂等键外部写入不得自动重试；断点续跑不得重复计数已完成项。
- **副作用不越过事务与验收边界**：数据库事务内的缓存失效、消息唤醒、外部清理等不可回滚动作统一挂入 `tx.afterCommit(...)` 或在提交成功后执行；新增或修改受审计字段时同步审计映射与展示文案，审计内容以本次事务实际提交状态为准，且审计补充查询失败不得使已提交写入报错；升级/迁移旧资源须在切换验收确认后再做破坏性删除。

### 错误分类与统一日志

- **保留系统级异常分类**：捕获 `fetch`、代理或外部调用异常时，先按结构化 `code` / `cause`（如 `EMFILE`、`ENOSPC`、部署方配置的实例级代理故障）保留系统异常，禁止将通用 `'fetch failed'` 无条件降级为 `UserConfigError`（4xx）。
- **统一日志入口与载荷脱敏**：服务端及被服务端调用的共享转换统一使用 `@fastgpt/service/common/logger`（`getLogger` + `LogCategories`，详见 [Logger 使用规范](../design/common/logger/index.md)）；共享纯转换如需告警，返回诊断信息交由调用方记录。错误通过 `error` 字段传入完整对象；日志与 OTel 严禁写入密钥、Token、完整签名 URL、完整 `response.headers`、完整对话/用户输入及上游未脱敏错误原文。

### 权限、凭据与输入安全

- **出参按调用方权限白名单返回**：子资源、批量结果按各自权限过滤，入口鉴权不覆盖其下全部子资源元数据；匿名分享与公开接口先完成公开裁剪再提取字段，不透出节点内部错误原文、上游响应体或堆栈。
- **凭据只写不回显，并与目标绑定**：密钥、代理账密保存后，读取接口仅返回是否已配置或掩码；部署方实例级凭据不得注入租户可执行环境（沙箱、插件、用户代码）。已存凭据只对保存时的目标（地址、区域、端点）有效：目标变化时须显式提供新凭据，判断目标是否变化以实际出站地址为准；连通性测试、保存与正式运行共用同一套凭据合并、地址解析与出站策略，测试结果才能代表实际可用。
- **不可信归档与路径边界**：解析用户上传的压缩包或表格（ZIP、tar、XLSX 等）前校验文件大小、解压后累计字节预算与条目路径归一化；目录边界校验使用规范化相对路径（禁仅用 `startsWith`），读写或删除本地路径前防范符号链接逃逸。
- **关键操作须考虑审计记录**：新增或修改涉及资源生命周期（创建/删除/覆盖导入）、权限与成员/协作者变更、安全/计费/系统配置变更、关键状态切换或对外发布/下线等关键写操作时，须评估并接入结构化审计日志（按归属作用域分别写入管理员审计或团队审计，同步枚举、展示文案与脱敏边界，严禁写入密钥、Token 等凭据原文）；对非关键操作（如只读查询、诊断探测）或是否需要审计、记录粒度存在不确定性的操作，不得擅自跳过或猜测，须在编码前明确列出并与用户确认。

### 资源有界与生命周期释放

- **用量有界**：数据规模由用户或外部输入决定时，按稳定游标分批读取，文件与归档流式处理（不整文件/整批读入内存）；后台并发任务设进程级上限；子进程输出、远端响应与日志缓冲设大小上限，超时后停止派发后续工作。
- **生命周期闭环**：使用原生 `fetch` 时，未消费或非 2xx 响应体显式 `cancel()` 或消费释放连接；连接池、socket、Stream、定时器与事件监听器在超时、取消及进程退出路径确定释放并排空缓冲。

## 数据库与持久化访问

本节保留跨层通用约束；DAL 仓储的契约、Mongo 实现、软删除与历史数据兼容、事务并发与测试要求见 [DAL 设计规范](./dal.md)。

### 数据写操作支持可选 `tx?: DbSession` 显式事务参数

涉及数据库写操作的 Repository 与 Service 方法统一支持可选的 `tx?: DbSession` 参数（从 `@fastgpt/dal/db/types` 导入，严禁使用 `AsyncLocalStorage` 隐式传播或直接暴露 Mongoose `ClientSession`）。事务统一通过 `@fastgpt/dal/db/transaction` 的 `runInTransaction` 发起，内部自动处理开启、提交、回滚、写冲突重试以及 `tx.afterCommit` 提交后副作用触发。

```typescript
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';

// mongo/repo.ts —— 通过基类 this.txOpts(tx) 透传底层会话
async createVersion({ data, tx }: { data: CreateVersionInput; tx?: DbSession }) {
  const [doc] = await this.model.create([data], this.txOpts(tx));
  return this.parseRow(doc.toObject());
}

// service.ts —— 外部已传入 tx 时直接复用，否则由 runInTransaction 开启新事务；缓存失效挂入 afterCommit
async createAppAndInitVersion({ data, tx }: { data: CreateAppWriteInput; tx?: DbSession }) {
  const execute = async (activeTx: DbSession) => {
    const app = await this.appRepo.createApp({ data, tx: activeTx });
    await this.versionRepo.createVersion({ data: { appId: app._id, version: 0 }, tx: activeTx });
    activeTx.afterCommit(() => invalidateTeamAppCache(data.teamId));
    return app;
  };

  if (tx !== undefined) {
    return execute(tx);
  }
  return runInTransaction(execute);
}
```

### 对象存储（S3）与数据库事务一致性

S3 与数据库不共享分布式事务，所有跨库一致性统一依托 `s3_ttls` 生命周期发件箱（写前挂 TTL → 事务内原子改/删/写 Outbox → 提交后即时冲刷或定时兜底 → 删除队列单出口物理执行）保证：
- **数据库事务内严禁执行任何 S3 物理 I/O**（`fastgpt/no-s3-io-in-transaction` 静态拦截，跨函数调用链须同等遵守）；
- **业务代码严禁直接物理删除 S3 或直投删除队列**（`fastgpt/no-direct-s3-delete` 静态拦截；`addS3DelJob` 唯一调用出口为 `common/s3/lifecycle/dispatcher.ts`，业务物理删除唯一出口为 `common/s3/queue/delete.ts`），且严禁引入「拷贝后立即删源对象」的 `move` 语义。

| 操作类型 | 事务外（S3 物理操作） | 事务内（仅操作 `s3_ttls` Outbox） | 失败 / 回滚兜底 |
| --- | --- | --- | --- |
| **上传** | 先写 Write-Ahead 临时 TTL 再上传（`createUpload*URL` / `uploadFileByBody` 默认 1h TTL / `uploadSkillPackage` / 运行期 `uploadArchiveStream` 传 2h TTL） | `removeS3TTL` / `refreshAvatar` / `removePackageTTL` 转永久 | 未转正对象到期由 10 分钟 Cron（`clearExpiredMinioFiles`）回收 |
| **复制 / 替代移动** | 事务外 `copy` / `copyAvatar` / `copySkillPackage`（默认带 24h 临时 TTL） | 目标 key 转正；源对象写 60s 延迟 TTL | 目标副本靠临时 TTL 回收，源对象保留可重试 |
| **替换** | 新对象先在事务外上传或拷贝（带临时 TTL） | 同一事务内新对象去 TTL + 旧对象写 60s 延迟 TTL（如 `refreshAvatar(new, old, session)`、沙盒旧归档） | 回滚后新对象自动过期、旧对象完好无损 |
| **延迟删除（`delayMs > 0`）** | 无 | 同一事务内 `scheduleS3Deletion({ key \| keys \| prefix, delayMs: 60_000, tx })` / `deleteAvatar` / `scheduleAvatarDeletion` 写入延迟 TTL（所有头像统一 60s） | 事务回滚则 TTL 写回滚，不误删线上文件；提交后到期由 Cron 清理 |
| **即时删除（`delayMs = 0`）** | 无（提交后由 `tx.afterCommit` 仅冲刷当次记录，不扫表） | 同一事务内 `scheduleS3Deletion({ key \| keys \| prefix, delayMs: 0, tx })` 或 `scheduleChatFilesDeletionByPrefix({ ..., tx })` 写入 0s Outbox 记录（单 key 走原子 `expireNowUpsert` 复用既有 TTL，批量 keys 自动 500 分片，统一携带 `ttlId`，Worker 处理成功后清登记） | 事务回滚则 Outbox 回滚不入队；提交后若 Redis 故障或进程中断，由 10 分钟 Cron 补发 |

- **写前预占 ID**：需要把业务 ID 编入 S3 key（如 `datasetId`、`skillId`）时，在事务外先 `new Types.ObjectId()` 生成 ID 并完成上传/拷贝，再在事务内携带同一 `_id` 落库并移除 TTL。
- **`uploadFileByBody` 的 `expiredTime: null` 适用条件**：`expiredTime` 默认写入 1h 临时 TTL；仅当对象天然归属父资源前缀统一清理、且不依赖独立业务事务转正时（例如 `invoke.ts` 产出的会话附件归属会话前缀随 Chat/App 删除统一清理），才允许显式传 `expiredTime: null` 跳过写 TTL。
- **前缀删除与可复用 ID 边界**：优先仅对不可复用 ID（如 ObjectId 型的 `dataset/<datasetId>/`、`chat/app/<appId>/`、`skill/<skillId>/`）使用 `prefix`；对于可复用 ID（如沙盒 `sandboxId`），新设计应绑定唯一代次 `objectKey` 防止延迟任务误伤重建对象。**明确豁免边界**：单/批量 Chat 会话附件统一按前缀批量登记删除，不处理固定/可复用 `chatId` 删后重建时的重放误删场景，不为此引入事务前列举快照或时间截断复杂度。
- **默认值与历史 Mongo 头像区分**：`S3BaseBucket.copy({ from, to, options })` 与 `S3AvatarSource.copyAvatar({ key, teamId, filename, temporary })` 均默认 `temporary = true`（写入 24h 临时 TTL）；除已明确无事务回滚路径的场景外，禁止显式传 `temporary: false`。业务入口复制可能包含历史 Mongo 图片的头像时，统一在事务外调 `prepareS3AvatarCopy({ teamId, imageUrl })` 仅复制 S3 托管头像，在事务内调 `copyLegacyMongoAvatar({ teamId, imageUrl, session })` 复制历史 Mongo 二进制图片，确保两类后端回滚语义一致。
- **区分省略与显式清空**：`refreshAvatar(undefined | '', old, session)` 视为本次不更新并直接返回；删除或清空旧头像必须显式调用 `deleteAvatar(old, session)` 或 `refreshAvatar(null, old, session)`。

```typescript
// ❌ 不好的实践：在事务内拷贝、直接物理删除 S3 对象，或在事务外直投删除队列
await mongoSessionRun(async (session) => {
  await MongoApp.updateOne({ _id: appId }, { avatar: newAvatar }, { session });
  await getS3AvatarSource().copyAvatar({ key: sourceAvatar, teamId, filename: 'avatar.png' });
  await getS3AvatarSource().removeObject(oldKey);
});

// ✅ 好的实践：事务外带临时 TTL 拷贝；事务内操作 s3_ttls Outbox（延迟 60s 或即时 0s）
const preparedAvatar = await prepareS3AvatarCopy({ teamId, imageUrl: sourceAvatar });
await mongoSessionRun(async (session) => {
  const avatar = await copyLegacyMongoAvatar({ teamId, imageUrl: preparedAvatar, session });
  await MongoApp.updateOne({ _id: appId }, { avatar }, { session });
  await getS3AvatarSource().refreshAvatar(avatar, oldAvatar, session);
});
// 删库 / 删集合 / 删会话等批量或前缀清理：在业务删除的同一事务内写 0s Outbox，提交后自动即时冲刷
await runInTransaction(async (tx) => {
  await scheduleS3Deletion({
    bucketName: 'private',
    prefix: `dataset/${datasetId}/`,
    delayMs: 0,
    tx
  });
});
```

### 显式投影与大字段过滤

- 业务列表、检索与批量回表查询须显式指定投影，仅读取所需字段，避免无投影拉取 `content`、`vectorData`、`fileContent`、大二进制等大字段。
- DAL 仓储读取出口统一经过 `parseRow` / `parseList` 归一化校验。

### 分页与列表查询

- 总数与列表数据使用同一组查询条件计算，不按先读到的状态手工加减；排序附带唯一副键（如 `_id`），保证结果集与排序键不变时同值记录顺序确定。`skip` 分页在翻页期间有写入时仍可能跨页重复或遗漏，需要稳定翻页时改用基于排序键的游标分页。
- 分页过滤优先使用能匹配复合索引前缀的等值条件，避免 `$nin`、`$ne` 等范围条件使索引后仍需内存排序；新增分页查询核对实际查询计划。

### 批量读写与事务边界

按[批量操作选型](./design-principles.md#批量操作选型)确定生效范围。对随用户数据增长的操作，逐层检查以下边界。

- **按实际工作量设上限**，包括单批读写行数、参数总量、数据大小和并发数。单个父项就可能超限时，子项也要分页。复用 DAL 分页和分片方法，避免全量拉取再切片、跨页累积全部结果或对整批启动无界 `Promise.all`。
- **在业务编排层划分提交单元**，批内需要原子生效的数据一起提交。禁止把无上限的批次循环包在同一笔外层事务中。检查调用方传入的 `tx`，不能在仓储内擅自脱离外层事务。拆分 `bulkWrite` 只限制单次命令，一条 `updateMany` 或 `deleteMany` 也可能命中整库。
- **按稳定排序和唯一副键扫描**，游标取实际扫描的末行。处理后记录会退出查询范围时，可反复取剩余首批，避免递增 `skip` 漏项。整批无进展时须退出或隔离失败项，不能空转或误报完成。新增或修改批量分页查询时，用含其他资源数据的实库核验首页和续页的执行计划，检查索引命中、扫描量、全表扫描和阻塞排序。
- **断点只能越过已提交结果或已登记恢复依据的记录**。无法通过重放还原的变更和计数须与断点同事务提交。允许部分失败的幂等批次，先提交成功项，再保存完整的未解决错误快照，最后推进断点（见[系统迁移规范](../skills/system/system-migration-development/SKILL.md#分批断点续跑)）。推进时校验任务身份和当前进度。能从剩余数据推导进度时无需另存游标。提交结果未知时按[异步控制、异常传播与清理](#异步控制异常传播与清理)处理。
- **为不可丢失的跨库操作保留恢复依据**。例如删除分块时，在同一事务登记本批向量 ID 并删除对应分块，提交后再执行外部删除。入队失败或任务丢失时能从登记补建，重复执行不产生额外副作用。
- **明确批间新增、删除、移动、换主和重复提交的处理方式**。冲突写入口须在服务端按实际影响范围互斥或复核版本，覆盖父目录级联和后台任务。恢复执行与首次执行共用完成条件，按实际生效点审计。用户可见的长任务应能在刷新后查询状态，区分已受理、处理中和已完成。

### MongoDB 4.4 `$lookup` 兼容

数据库侧过滤、排序或分页必须保留 `$lookup` 时，可缺省外键在 `let` 中必须用 `$ifNull: ['$field', null]` 归一化，防止 MongoDB 4.4/5.0 因 missing 字段跳过索引改写退化为全表扫描。

### 跨集合补充字段优先应用层批量回表

跨集合补充展示字段，且外键高度重复、被关联文档较大无覆盖索引，或展示列可选时，优先在应用层按需批量回表：

- 业务层去重收集 `EntityId` 后调用目标域仓储的批量窄投影方法（仓储内部用 `findManyByInChunks` 分片），用返回的字符串 ID 建 `Map`；不在业务层引用裸 `MongoXxx` Model 或自行转换 `ObjectId`。
- 多批次弱一致性从库读取（如日志流式导出）传 `useReadReplica: true`；跨批次缓存应**仅持久化实际命中的结果**，不得将从库查空永久固化为整次导出内已确认的缺失。对未命中 ID 可采用**批次指数退避 + TTL 过期重查**（如 `createAppVersionNameLoader`），兼顾跨多批复制延迟自动追平与防止已删除历史外键在数百批次中线性空查。
- 同一业务域（如列表与导出）的底层批量查询与统计口径应沉淀在仓储/数据访问层共用，避免在 API 路由层双写导致口径漂移。

```typescript
// ✅ 好的实践：去重后经仓储窄投影批量回表，用字符串 ID 建 Map
const versionIds = Array.from(new Set(rows.map((row) => row.appVersionId).filter(Boolean)));
const versions =
  versionIds.length > 0
    ? await appVersionRepo.listNamesByIds({ teamId, ids: versionIds, useReadReplica: true })
    : [];
const versionNameMap = new Map(versions.map((version) => [version._id, version.versionName ?? null]));
```

## 前端组件规范

### 可交互元素支持键盘操作

- 点击即触发操作的元素使用原生 `button` 或 Chakra `Button` / `IconButton`，不在 `Th`、`Box`、`Flex` 上直接绑定 `onClick`；表头排序把按钮放在 `Th` 内，并在 `Th` 上标注 `aria-sort`，纯图标按钮提供 `aria-label`。
- 保留可见的键盘焦点样式；固定表头等拆分滚动容器的组件，键盘聚焦触发滚动时须同步各容器的滚动位置，避免表头与表体错位。

### 单行可能溢出文本使用 `MyTooltip` 的 `showOnlyWhenOverflow`

下拉选项、选择器回显、侧栏标题、列表单元格，以及与右侧标签/操作按钮同行排列的文本等**单行展示且可能发生截断的文案**（尤其是团队名、应用名、知识库名、用户名、文件名等长度不可控内容），必须统一使用 `@fastgpt/web/components/common/MyTooltip` 并开启 `showOnlyWhenOverflow`：

- **`label` 传完整原始文本，并启用 `showOnlyWhenOverflow`**：未溢出时不弹出多余提示，真正截断时 hover/focus 展示完整文案；禁止只加省略号不给提示、无条件弹出 Tooltip，或在业务组件里重复手写按字数估算 / `scrollWidth > clientWidth` 测量逻辑。
- **直接子节点为单个可转发 `ref` 的截断元素**：`showOnlyWhenOverflow` 会自动以 `shouldWrapChildren={false}` 向直接子节点注入测量 `ref`，因此直接子节点应为 Chakra `Box` / `Text` 或原生元素（不可包 Fragment 或非 `forwardRef` 组件）。
- **单行截断与 Flex 布局约束**：单行文本优先使用 `overflow={'hidden'} textOverflow={'ellipsis'} whiteSpace={'nowrap'}`（或 `isTruncated` / `className={'textEllipsis'}`），在 Flex 容器内配合 `minW={0}`（占满剩余宽度时加 `flex={1}`），相邻图标或标签加 `flexShrink={0}`；避免在继承 `whiteSpace="pre-wrap"` 的菜单项中只用 `noOfLines={1}` 导致按空格提前折行截断。

```tsx
import { Box, Flex } from '@chakra-ui/react';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyTag from '@fastgpt/web/components/common/Tag';

// ❌ 不好的实践：仅做单行截断，溢出后无法查看完整名称；或无条件弹出 Tooltip
<Flex alignItems={'center'} flex={1} minW={0} gap={2}>
  <Box noOfLines={1}>{team.teamName}</Box>
  <MyTag flexShrink={0}>{myTeamTagLabel}</MyTag>
</Flex>

// ✅ 好的实践：单行省略配合 MyTooltip showOnlyWhenOverflow，仅溢出时提示完整文案
<Flex alignItems={'center'} flex={1} minW={0} gap={2}>
  <MyTooltip label={team.teamName} showOnlyWhenOverflow>
    <Box flex={1} minW={0} overflow={'hidden'} textOverflow={'ellipsis'} whiteSpace={'nowrap'}>
      {team.teamName}
    </Box>
  </MyTooltip>
  <MyTag flexShrink={0}>{myTeamTagLabel}</MyTag>
</Flex>
```

## i18n 与翻译规范

### i18n 文案

- 每个用户可见文案 key 必须以完整静态字面量注册（前端 `t('ns:key')`、服务端或映射表 `i18nT('ns:key')`）；新增 key 时补齐 [LocaleList](../../packages/global/common/i18n/type.ts) 全部语言。
- 运行时从已静态注册的映射中选取完整 key（如工作流诊断按错误码选取 `i18nT` 注册的 key），或使用后端、配置下发的已注册完整 key 时，按[动态 i18n Key 收窄调用边界](#规避高开销类型实例化热点不以牺牲契约为代价)调用。

### 禁止在 UI 文案中硬编码品牌名

所有语言包（`packages/web/i18n/*/*.json`）中的用户可见文案禁止硬编码 `FastGPT`，确保自定义站点名称（`feConfigs.systemTitle`）与白标部署表现一致：

- **通用功能、提示与无参文案统一用「系统」或中性表述**：配置说明、操作提示、输入框占位、后端无插值报错等不依赖品牌名的场景，统一使用「系统」（`en`: `the system`、`zh-Hant`: `系統`、`ko-KR`: `시스템`、`tr-TR`: `sistem`）或省略主语的自然表达；外语翻译严禁在中文原文不含品牌名时自行补写 `FastGPT`。
- **确需展示产品/品牌名称的场景统一用 `{{systemName}}` 变量**：如分享页品牌标识、企业认证引导、套餐权益说明、团队邀请链接等，文案中统一写 `{{systemName}}`，由前端调用方显式传入 `feConfigs?.systemTitle || 'FastGPT'`（确保不裸露未插值占位符）。
- **允许保留的例外**：官网与文档 URL（如 `https://fastgpt.in`、`https://doc.fastgpt.cn/...`）、静态资源路径（如 `/imgs/...`）、默认配置前缀及服务/镜像名等技术标识（如默认 OpenAPI Key 前缀 `fastgpt`、`fastgpt-plugin`）。

```tsx
// ❌ 不好的实践：在语言包中硬编码 FastGPT，白标站点无法替换
// zh-CN: "FastGPT 校验链接并转发文件流" / "显示 FastGPT 标识"
t('common:share_brand');

// ✅ 好的实践：通用功能写「系统」，品牌展示走 {{systemName}} 变量
// zh-CN: "系统校验链接并转发文件流" / "显示{{systemName}}标识"
t('common:share_brand', { systemName: feConfigs?.systemTitle || 'FastGPT' });
```

## TypeScript 编译性能与 Composite 规范

`packages/{global,dal,web,service}` 通过 `tsconfig.composite.json` 接入 Project References（`tsc -b`），用于将 `projects/app` 的类型检查拆分为分层增量构建。日常开发须遵守以下约定：

### Composite 包导出须满足 `--declaration` 可序列化

开启 `declaration: true` 后，每个导出符号都须生成可移植的 `.d.ts`。IDE 使用普通 `tsconfig.json`，无法提前发现 `TS2883` / `TS7056`。改动 `packages/*` 导出签名后必须运行 `pnpm --filter @fastgpt/app typecheck`。

- **避免泄露 pnpm 传递依赖类型**：导出函数不得隐式返回未直接声明在当前包 `package.json` 的内部类型（如 `mongoose` 底层的 `mongodb.DeleteResult`、`multer` 底层的 `@types/express`、`lodash-es` 底层的 `@types/lodash`）。
- **Mongo 返回值复用统一导出类型**：`packages/service` 中直接返回 `deleteOne` / `deleteMany` / `bulkWrite` / `collection.find` / `GridFS` 流的导出函数，统一标注 `packages/service/common/mongo` 导出的真实类型别名（`MongoDeleteResult`、`MongoBulkWriteResult`、`MongoFindCursor`、`MongoGridFSBucketReadStream`），不手写局部结构镜像，也不弱化为 `Record<string, unknown>`。
- **遏制超长泛型推导**：含泛型 `.populate<T>().lean()` 的导出函数显式标注返回类型与 `.lean<...>()`（避免 `TS7056`）；`memoize`、Zustand 中间件、聚合 OpenAPI 文档（`oas31.OpenAPIObject`）等深度推导导出显式声明外部可见类型。

```typescript
import type { ClientSession, MongoDeleteResult } from '../../../common/mongo';

// ❌ 不好的实践：隐式返回传递依赖 mongodb.DeleteResult，触发 TS2883
export const cleanCountLimit = async ({ teamId }: { teamId: string }) =>
  MongoCountLimit.deleteMany({ key: teamId });

// ✅ 好的实践：显式标注 common/mongo 导出的真实驱动类型
export const cleanCountLimit = async ({
  teamId,
  session
}: {
  teamId: string;
  session?: ClientSession;
}): Promise<MongoDeleteResult> => MongoCountLimit.deleteMany({ key: teamId }, { session });
```

### 规避高开销类型实例化热点，不以牺牲契约为代价

- **动态 i18n Key 收窄调用边界**：项目 i18next 联合类型包含数千个 key，运行期动态字符串在 React 组件/Hook 中统一使用 `useSafeTranslation()`（`@fastgpt/web/hooks/useSafeTranslation`），静态映射保留字面量联合类型（`as const`），避免触发全量重载分发。
- **表单泛型剔除无关递归字段**：`useForm<T>()` 仅包含表单实际 `register` / `watch` 的字段，用 `Omit<...>` 排除深层递归字段（如 `workflow`），避免 `FieldPath<T>` 递归路径展开爆炸。
- **严禁破坏公共类型契约的“伪优化”**：不得为压 `.d.ts` 体积将公开 Zod Object 强擦除为 `z.ZodType`（会丢失 `.shape` / `.strict()` / `.safeExtend()`），也不得破坏已发布 SDK 的 `protected` 继承契约。

```typescript
// ❌ 不好的实践：触发全量 6,000+ i18n key 重载分发
const text = t(dynamicLabel as any);

// ✅ 好的实践：React 组件/Hook 使用 useSafeTranslation() 直接消费动态 key
const { t } = useSafeTranslation();
const text = t(dynamicLabel);
```

### `tsconfig.json` 与 `tsconfig.typecheck.json` 职责分离

- 应用的 `tsconfig.json` 服务于 IDE 与 `next dev` / Turbopack，保留 `sdk/*/src` 源码 `paths` 映射以保证开发态联动，禁止写跨包宽泛 glob（如 `../../packages/**/*.ts`），并保持随镜像交付的 `scripts/**/*.ts` 纳入检查。
- `tsconfig.typecheck.json` 专用于 `tsc -b` 增量检查，在此覆写 `paths` 消费预构建 SDK 声明并引用各包 `tsconfig.composite.json`。
- 因 `tsdown` 声明构建不执行完整类型检查，凡被 `tsconfig.typecheck.json` 改为消费声明、但仍由镜像编译源码的 workspace SDK（如 `@fastgpt-sdk/storage`、`@fastgpt-sdk/otel`、`@fastgpt-sdk/sandbox-adapter`），其源码类型检查归属各自 workspace 的 `typecheck` 脚本，且必须同步接入所有启用 `SKIP_TYPE_CHECK=true` 的 CI `typecheck-app` 门禁。
