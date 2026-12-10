# Zod 枚举兜底规范与底层抽象优化设计

> 初始全仓复杂度扫描基线：commit `741026b0a1`（扫描 5,807 个 TS/TSX 文件 / 3,977 个非测试源码；不含未初始化的 `pro/` 子模块）。
> P0 落地基线已对齐 `upstream/main`（commit `1469e5fe5c`），ESLint 实测开源主仓（含 `projects/marketplace`）存量裸 `z.enum`/`z.nativeEnum` 基线为 **201 个文件 / 515 处**（记录于 `scripts/eslint/zodEnumBaseline.mjs`）。

---

## 1. 问题根因（第一性原理）

线上已多次发生历史枚举值或跨版本枚举值导致接口 500 的事故（如 `#8333` ChatSource、`#8402` 旧交互选择、`#8070` 审计 `currentType`）。根因不在单点漏写 `.catch()`，而在三层结构性缺陷：

1. **封闭世界默认失败**：Zod `z.enum(...)` 默认对任何未知值直接抛 `ZodError`。FastGPT 迭代快、MongoDB 历史文档不强迁移、滚动升级存在新写旧读、浏览器 localStorage / URL / Redis 缓存会长期滞留旧值，单字段未知枚举会炸穿整条记录或整页列表。
2. **声明高度碎片化且读写耦合**：
   - 全仓非测试源码共 **449 处** Zod 枚举位点（`z.enum` 423 + 废弃 `z.nativeEnum` 18 + `z.union(literals)` 8），仅 **6 处（1.3%）** 直接带 `.catch(...)`。
   - 高频枚举被分散重复定义（`AppTypeEnum` 15 处、`StandardSubLevelEnum` 12 处、`ChatSourceTypeEnum` 10 处、内联 `['tool', 'moderation']` 8 处），且 **37 处**只写了 `.default(...)` 误以为能兜底非法值（实际 `.default()` 仅处理 `undefined`，非法值照样抛错）。
3. **盲目加 `.catch()` 会引入四类次生灾难**：
   - **OpenAPI 必填语义破坏**：`packages/global/openapi/generation.ts:26` 通过 `schema.safeParse(undefined).success` 判定字段是否必填。直接对必填枚举写 `.catch('unknown')` 会让 `safeParse(undefined)` 返回 `true`，导致必填参数被错误标成可选且漏传不报错。
   - **权限/计费/写路径静默越权或脏写入**：把 `ChatSourceTypeEnum`、`StandardSubLevelEnum`、`BillTypeEnum` 等写接口或权限字段静默 catch 为合法业务值（如 `app`、`free`、`confirm`），会造成越权串台或错误扣费/发权益。
   - **核心 TS `enum` 污染导致编译爆炸**：`FlowNodeTypeEnum`（190 文件 / 25 个字典表）、`WorkflowIOValueTypeEnum`（120 文件）、`AppTypeEnum`（101 文件 / 28 个字典表）若直接往 TS `enum` 本体加 `unknown`，会污染整个执行引擎与前端映射表。
   - **语法与类型硬边界**：数字枚举（8 个，如 `ChatGenerateStatusEnum`、`InvoiceStatusEnum`）不可 `.catch('unknown')`；`z.discriminatedUnion` 判别键（7 处）不能在单分支判别字段加 `.catch()`；`z.record(z.enum(...), V)` 键枚举（1 处）加 `.catch()` 会导致多未知键覆盖写进同一个键。

---

## 2. 底层抽象设计（`@fastgpt/global/common/zod`）

核心原则：**全仓禁止裸写 `z.enum(...)` / `z.nativeEnum(...)`，统一收口到 4 个语义化原语；保持领域 TS `enum` 纯净，在 Zod 读边界派生联合类型，由 TypeScript 编译器强制业务入口显式收窄处理。**

```
外部/DB/缓存/旧客户端输入
   │
   ├─► 读路径 / 持久化 / 响应 / 配置 / 查询过滤
   │     ├─ 必填且须有值 ──► fallbackEnum(Enum, fallback = 'unknown')      → 输出 E | 'unknown'（或安全默认态）
   │     ├─ 可选/可缺省   ──► optionalFallbackEnum(Enum)                   → 输出 E | undefined（缺失与未知统一降级）
   │     └─ 必填+保留OAS  ──► requiredFallbackEnum(Enum, fallback)         → 缺失/非字符串报错，未知字符串回退且保留 OpenAPI required & enum
   │
   └─► 写路径高危变更 / 协议判别器 / 启动强校验（按拍板方案 A）
         └─ 不可静默降级  ──► strictEnum(Enum, { reason })                 → 配合 parseApiInput 返回 400（不报 Otel 500）
```

### 2.1 四大标准原语草案

位于 `packages/global/common/zod/enum.ts`（并从 `packages/global/common/zod/index.ts` 显式按定义导出——注意遵守禁止 re-export 规范，使用方直接从 `@fastgpt/global/common/zod/enum` 导入）：

```typescript
import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';

export const UNKNOWN_ENUM_VALUE = 'unknown' as const;
export type UnknownEnumValue = typeof UNKNOWN_ENUM_VALUE;

type StringEnumLike = Record<string, string> | readonly [string, ...string[]];
type EnumValue<T extends StringEnumLike> = T extends readonly (infer V extends string)[]
  ? V
  : T[keyof T];

/**
 * 1. 必有值回退枚举（读路径 / 持久化 / 响应 / 配置首选）。
 * - 源 TS enum 保持纯净不加 unknown；本函数在 Zod 输出层扩展为 `E | F`。
 * - 不传 fallback 时默认回退 `'unknown'`，由 TS 编译器强制业务侧显式处理未知分支。
 * - 仅在无副作用的展示/策略默认值（如 `'auto'`、`'offline'`、`'desc'`）才显式传入业务默认态。
 * - 注意：若字段本身可选，必须在其外层再调用 `.optional()` 或改用 `optionalFallbackEnum`，
 *   避免缺失字段被虚构成 `'unknown'`。
 */
export function fallbackEnum<const T extends StringEnumLike>(
  values: T
): z.ZodCatch<z.ZodType<EnumValue<T> | UnknownEnumValue>>;
export function fallbackEnum<const T extends StringEnumLike, const F extends EnumValue<T>>(
  values: T,
  fallback: F
): z.ZodCatch<z.ZodType<EnumValue<T>>>;
export function fallbackEnum(values: StringEnumLike, fallback?: string) {
  const list = Array.isArray(values) ? [...values] : Object.values(values);
  if (fallback !== undefined) {
    return z.enum(list as [string, ...string[]]).catch(fallback);
  }
  const extended = list.includes(UNKNOWN_ENUM_VALUE) ? list : [...list, UNKNOWN_ENUM_VALUE];
  return z.enum(extended as [string, ...string[]]).catch(UNKNOWN_ENUM_VALUE);
}

/**
 * 2. 可选/可降级枚举（缺失值、null 与无法识别的旧值统一回退为 undefined）。
 * 适用于历史可选扩展字段、数字枚举降级、列表筛选查询参数、浏览器草稿等。
 */
export const optionalFallbackEnum = <const T extends Record<string, string | number> | readonly [string, ...string[]]>(
  values: T
) => z.enum(values as any).optional().catch(undefined);

/**
 * 3. 必填但允许未知值降级的枚举（保留 OpenAPI `required: true` 与 `enum` 列表）。
 * - 缺失 / null / 空串 / 非字符串 → 校验失败（`safeParse(undefined).success === false`，OpenAPI 保持 required）。
 * - 非空未知字符串 → 经 `.catch(fallback)` 降级给业务侧处理。
 * - 通过 OpenAPI meta override 补偿 `.pipe()` 在 `zod-openapi` 下的 JSON Schema 丢失问题。
 */
export const requiredFallbackEnum = <const T extends StringEnumLike>(
  values: T,
  fallback: string = UNKNOWN_ENUM_VALUE
) => {
  const list = Array.isArray(values) ? [...values] : Object.values(values);
  const extended = list.includes(fallback) ? list : [...list, fallback];
  return z
    .string()
    .min(1)
    .pipe(z.enum(extended as [string, ...string[]]).catch(fallback))
    .meta({
      override: ({ jsonSchema }) => {
        jsonSchema.type = 'string';
        jsonSchema.enum = list;
      }
    } satisfies Pick<ZodOpenApiMetadata, 'override'>);
};

/**
 * 4. 显式严格枚举（仅用于不可静默降级的边界，必须写明 reason）。
 * 适用场景：写路径变更/权限/计费入参、discriminatedUnion 判别键、底层协议强校验、启动期 ENV 强校验。
 */
export const strictEnum = <
  const T extends Record<string, string | number> | readonly [string, ...string[]]
>(
  values: T,
  _options: { reason: string }
) => z.enum(values as any);
```

> [!NOTE]
> 数字枚举（如 `ChatGenerateStatusEnum`、`InvoiceStatusEnum`、`EvaluationStatusEnum`、`ChannelStatusEnum`）单独提供 `fallbackNumericEnum(Enum, fallbackNumber)` 或统一使用 `optionalFallbackEnum(Enum)`，严禁将数字枚举回退为字符串 `'unknown'`。

---

## 3. 代码规范条款（拟升级 `.agents/code/syntax.md`）

### 3.1 Schema 声明规范
1. **禁止裸写 `z.enum(...)` / `z.nativeEnum(...)` / 纯字面量 `z.union([z.literal(...)])`**，一律通过 `@fastgpt/global/common/zod/enum` 的 4 个原语声明，并清理全部 18 处 Zod v3 `z.nativeEnum`。
2. **禁止用 `.default(...)` 替代 `.catch(...)`**：`.default()` 只处理 `undefined`，无法兜底历史非法值；需要“缺失与非法统一兜底”时直接使用 `fallbackEnum(E, defaultVal)`。
3. **单一可信源与读写分离**：
   - 每个跨文件复用的业务枚举必须在所属域 `packages/global/**/schema.ts` 或 `type.ts` 中集中定义共享的 `XxxReadSchema`（带 `.catch`）与按需导出的 `XxxWriteSchema`（`strictEnum` 或 `requiredFallbackEnum`），禁止在 OpenAPI/Service/前端多处重复手写 `z.enum(XxxEnum)`。
   - 可选字段严禁对 `undefined` 虚构出 `'unknown'`，统一用 `optionalFallbackEnum` 或 `fallbackEnum(...).optional()`。
4. **特殊结构规范**：
   - `z.discriminatedUnion` 判别键必须保留 `strictEnum`，历史不兼容分支必须在 **union 整体或外层数组**做兜底（增加未知分支或数组逐项容错过滤）。
   - `z.record(keyEnum, value)` 严禁对 key 枚举直接加 `.catch()`，应使用 `z.partialRecord` 并在外层 `preprocess/transform` 清洗或聚合未知键。

### 3.2 业务消费处理铁律
1. **入口收窄、内核纯净**：
   - 保持高频核心 TS `enum`（如 `FlowNodeTypeEnum`、`AppTypeEnum`、`WorkflowIOValueTypeEnum`）不引入 `'unknown'` 成员。
   - 在读/解析边界产出 `E | 'unknown'` 或 `E | undefined`；业务消费入口必须先显式分流处理未知态，收窄为纯净 `E` 后再交由核心引擎或字典表。
2. **严禁伪造有效业务动作**：未知值绝不可映射为 `confirm`、`admin`、`app`（跨资源鉴权）、`active`（已激活）、`pass`（审核放行）或付费套餐等级。
3. **分场景标准业务动作**：
   - **展示/列表/详情**：保留记录可读，展示中性未知标签（i18n「未知/不支持的类型」），禁用依赖类型的跳转或写操作按钮。
   - **统计/图表/导出**：显式归入「未知」分组或按口径过滤，并与筛选条件保持一致（参考 `#8333` `ChatSourceEnum.unknown`）。
   - **执行/工作流/审核/权限**：遇到 `unknown` / `undefined` 时 fail-closed（跳过执行、拦截操作或提示需升级/重建），严禁落入 `else` 默认放行。
   - **前端本地缓存 / URL 筛选器**：未知筛选值直接回退为 `'all'` 或清空该筛选项，绝不阻断页面渲染。
4. **回归单测要求**：凡涉及枚举读边界的改造，必须覆盖 3 类用例——① 合法值原语义、② 未知旧值/脏值按预期回退且不破坏同记录其他字段、③ 业务消费端对回退值的正确处理。

### 3.3 ESLint 自动化门禁（`scripts/eslint/noRawZodEnum.mjs` + `eslint.config.mjs`）
在仓库统一的 `fastgptEslintPlugin`（`scripts/eslint/fastgptPlugin.mjs`）中注册规则 `fastgpt/no-raw-zod-enum`：
- 禁止除 `packages/global/common/zod/enum.ts` 及测试文件外的源码直接调用 `z.enum()`、`zod.enum()`、`z.nativeEnum()`、`zod.nativeEnum()`，并校验 `strictEnum()` 必须提供非空 `{ reason }`。
- 开源主仓默认 `error` 强制拦截所有新增违规；存量未改造文件维护在 `scripts/eslint/zodEnumBaseline.mjs` 暂按 `warn` 告警（P1–P3 每完成一批迁移即移除对应路径升级为 `error`）；`pro/` 在补齐基线前暂按 `warn` 提示，避免误阻断 Pro CI。

### 3.4 收敛架构门禁（自底向上，P2 Wave 2+ 强制遵守）
基于 P1 与 P2 Wave 1 复盘结论，后续改造一律遵守以下 4 条收敛约定，禁止逐 PR 局部打补丁导致代码发散：
1. **命名契约唯一**：新增枚举契约统一命名为 `XxxWriteSchema`（`strictEnum`）与 `XxxReadSchema`（`fallbackEnum` / `optionalFallbackEnum`）；仅在存量外部或 `pro` 强依赖既有导出名时保留别名并注释指向，禁止新造 `*StrictSchema` 等变体后缀。
2. **前后端读边界闭环**：凡响应体含 `*ReadSchema` 枚举的接口，客户端必须在对应的 `projects/app/src/web/**/api.ts` 中通过 `@/web/common/api/readBoundary`（`normalizeListResponse` / `normalizeArrayResponse`）或读归一化函数收口，禁止依赖“后端会先替旧前端降级”的假设，也禁止在 React 组件内零散调用 `.safeParse()`。
3. **查询筛选入参两分法**：请求体/Query 中的筛选枚举**默认使用 `strictEnum`（400）**——特别是数组多选筛选、审计/导出/计费等改变结果集语义的入参，禁止在数组内用 `.filter()` 静默丢弃部分条件或静默放宽为“全部”；仅当明确需要兼容旧端 URL/书签单值筛选时，采用鉴权后精确返回空集（`requiredFallbackEnum`）。
4. **领域映射纯函数化、保持 UI 薄层**：枚举到文案/色值/徽标的映射统一收敛为所属业务域的单处纯函数（如 `getUsageSourceLabel`、`getInvoiceStatusMeta`、`summarizeModelStatuses`），页面组件直接消费纯函数，禁止在多个 TSX 文件重复编写 `=== UNKNOWN_ENUM_VALUE` 分支与重复样式。

---

## 4. 已拍板架构决策（采用方案 A）

已确认按**方案 A** 执行：全仓禁裸 `z.enum`/`z.nativeEnum`，读/持久化/响应/查询/缓存强制兜底，高危写路径/判别键/协议/ENV 使用显式 `strictEnum(E, { reason })` 配合 `parseApiInput` 返回 400；数字枚举优先 `optionalFallbackEnum`（回退 `undefined`），确需必填数值时使用 `fallbackNumericEnum`。

| 决策项 | 方案 A（推荐） | 方案 B（零例外全量 catch） |
| --- | --- | --- |
| **写路径 / 高危变更入参 / 协议 / ENV**（约 23 处写接口 + 14 处 ENV + 6 处 Redis 协议 + 7 处 DU 判别键） | **分层兜底**：全仓禁裸 `z.enum`；读/持久化/响应/查询/缓存/配置 **100% 强制 `.catch()`**；写路径变更/鉴权计费/协议/ENV 使用显式 **`strictEnum(E, { reason })`**，配合 `parseApiInput` 返回 400（不报 Otel 500） | 连写路径入参也全部 `.catch('unknown')` / `.catch(undefined)`，再在每个写 API handler 入口手工 `if (val === 'unknown') return Promise.reject(...)`（DU 判别键与 Record Key 仍受 Zod 语法限制需外层处理） |
| **第一性原理评估** | 读路径 100% 不炸、写路径不靠人肉 `if` 防漏（零静默脏写/越权风险）、OpenAPI 入参文档精准无 `'unknown'` 噪音 | 每个写接口都需手写拦截分支，漏写即线上安全/脏数据事故，且 OpenAPI 易失真 |
| **数字枚举兜底**（7 个待改：`ChatGenerateStatusEnum`、`InvoiceStatusEnum`、`EvaluationStatusEnum`、`ChannelStatusEnum`、`LicenseSchemaVersion`、`ChannelManualStatus`、`InvitationUsedTimesLimit`） | **首选 `optionalFallbackEnum`（回退 `undefined`）**；确需必填数值展示的（如 `ChatGenerateStatusEnum`）显式声明安全数字默认态 | 统一往所有数字枚举里新增 `unknown = -1` 成员（会破坏现有 `Record<Enum, ...>` 和后端数字比较逻辑） |

---

## 5. 全仓扫描总览与复杂度分级

### 5.1 总盘子（数字 100% 闭环）
- **Zod 枚举调用位点（非测试源码）**：**449 处**
  - 已直接带 `.catch(...)`：**6 处**（1.3%）
  - 开放字符串联合 `.or(z.string())`：**2 处**（`NodeInputKeyEnum`、`NodeOutputKeyEnum`，不因未知字符串报错）
  - 底层 Redis 协议/URL 强校验豁免：**6 处**（`RedisBinaryReply` 4 处、`SessionHashSchema.isRoot` 1 处、`RedisTcpUrlSchema.protocol` 1 处）
  - **待改造/待收口位点**：**435 处**（含 37 处仅 `.default()` 无 `.catch()`、18 处 `z.nativeEnum`、8 处结构特殊位点）
- **去重归并后的逻辑枚举实体**：**252 个**（120 个命名枚举 + 132 个内联枚举）
  - 已合规（DONE）：**1 个**（`ChatUpstreamProtocolSchema`）
  - 豁免（EXEMPT）：**5 个**（2 个开放键 + 3 个底层 Redis 协议）
  - **需要改造的旧枚举**：**246 个**（其中 5 个仅局部加了 `.catch`，其余位点仍裸写）

### 5.2 复杂度量化标准与分布

每个枚举按 5 个客观维度累计得分（消费文件广度 1~5 分 + 重复定义位点数 0~3 分 + `switch`/`Record`/Mongo 强穷尽点 0~3 分 + 前后端跨层 +1 + 读写耦合/高危域/数字枚举/结构特殊各 +1）：

| 复杂度 | 逻辑枚举数 | 覆盖位点数（待改） | 典型特征 | 代表枚举 |
| --- | ---: | ---: | --- | --- |
| **XL（极复杂）** | **11** | 70（70） | 消费文件 ≥ 60 或高耦合高频核心域，需读写分离 + 入口收窄避免污染内核 | `AppTypeEnum` (15处/101文件)、`StandardSubLevelEnum` (12处/28文件)、`ChatSourceTypeEnum` (10处/115文件)、`FlowNodeTypeEnum` (5处/190文件)、`WorkflowIOValueTypeEnum` (8处/120文件)、`FlowNodeInputTypeEnum` (5处/119文件)、`DatasetTypeEnum` (6处/45文件)、`TrainingModeEnum` (5处/34文件)、`ModelTypeEnum` (2处/78文件)、`ChatRoleEnum` (1处/68文件)、`FlowNodeOutputTypeEnum` (1处/67文件) |
| **L（复杂）** | **31** | 115（114） | 消费文件 20~59，或高危商业化/权限审核/数字枚举/高重复位点 | `DatasetCollectionTypeEnum`、`ChatSourceEnum`、`PublishChannelEnum`、`UsageSourceEnum`、`ChatFileTypeEnum`、`DatasetSearchModeEnum`、`DatasetCollectionDataProcessModeEnum`、`ChatGenerateStatusEnum`、`TeamMemberStatusEnum`、`SubTypeEnum`、`SubModeEnum`、`BillTypeEnum`、`BillStatusEnum`、`BillPayWayEnum`、`ModerationStageEnum`、`AuditResourceTypeEnum`、`MarketplacePluginType` 等 |
| **M（中等）** | **61** | 105（101） | 多点内联重复、持久化系统配置、中等引用面、数字枚举、DU 判别键外层改造 | `FolderPathType` (5处)、`DatasetSearchTagOp` (5处DU)、`ModerationVerdict` (3处)、`StorageDownloadUrlMode` (3处)、`InvoiceStatusEnum`、`EvaluationStatusEnum`、`SystemInstanceConfig` 持久化配置项等 |
| **S（简单）** | **143** | 150（150） | 单点/低耦合局部 Schema、可选查询、前端筛选缓存、ENV/CLI/单值枚举 | 局部状态展示枚举、前端 `CreatorFilterSchema.mode`、单点错误码、ENV/CLI 选项等 |
| **EXEMPT / DONE** | **6** | 9（0） | 已合规或开放字符串联合/底层 Redis 协议强校验 | `ChatUpstreamProtocolSchema`、`NodeInputKeyEnum`、`NodeOutputKeyEnum`、`RedisBinaryReply` 等 |
| **合计** | **252** | **449（435）** | 全仓 10 大业务域完整覆盖（完整明细见交互 HTML 报告） | — |

---

## 6. 分期实施 TODO

> 已确认采用方案 A，P0 开源主仓基建已落地，后续按 P1–P3 分批推进：

- [x] **P0：底层基建与规范落地**
  - [x] 新增 `packages/global/common/zod/enum.ts`（`fallbackEnum`、`fallbackNumericEnum`、`optionalFallbackEnum`、`requiredFallbackEnum`、`strictEnum`）及完整单测（`packages/global/test/common/zod/enum.test.ts`，含 `zod-openapi` 与名义类型收窄验证）
  - [x] 升级 `.agents/code/syntax.md` 的 Zod 枚举规范章节
  - [x] 在 `scripts/eslint/fastgptPlugin.mjs` 与 `eslint.config.mjs` 接入 `fastgpt/no-raw-zod-enum` 门禁（`scripts/eslint/noRawZodEnum.mjs` + 含 `projects/marketplace` 在内的 201 文件存量基线 `scripts/eslint/zodEnumBaseline.mjs`，主仓与市场新增文件强制 `error`、存量基线与 `pro/` 暂按 `warn`，附门禁单测 `test/eslint/noRawZodEnum.test.ts`）
  - [ ] 同步在含 `pro/` 子模块的环境补扫商业版存量基线，并将 `pro/` 升级为 `error` 门禁
- [ ] **P1：高爆雷读路径快速止血（优先改 37 处 `.default()` 无 `.catch()` + 持久化配置/缓存 + 5 个部分合规枚举收口 + 18 处 `z.nativeEnum` 清理）**
  - [ ] 系统持久化配置（`packages/global/common/system/config/schemas/*` 10 处）与前端本地缓存/筛选（`inputDraft`、`filters/utils.ts` 6 处）全部补 `.catch()`
  - [ ] 收口 5 个部分合规枚举（`ChatSourceEnum`、`TeamAuditEventList`、`DatasetSearchModeFilterValues`、`DatasetIndexScaleValues`、`VectorEngineMetricValues`）与 18 处 `z.nativeEnum`
  - [ ] 推进 **143 个 S 级** + **61 个 M 级**低风险读路径与 23 组重复内联枚举收口
- [ ] **P2：高危业务与高频领域收口（31 个 L 级）**
  - [ ] 按域拆分改造：对话发布渠道 → 知识库检索 → 商业化计费（严格读写分离）→ 用户权限审计（严格 fail-closed）→ 插件审核
  - [ ] 集中处理 7 个待改数字枚举与 8 处结构特殊位点（7 处 `discriminatedUnion` 外层容错 + 1 处 `TrainingCountsSchema` `partialRecord`/清洗）
- [ ] **P3：核心超大枚举边界治理与全仓门禁闭环（11 个 XL 级）**
  - [ ] 按「TS `enum` 纯净 + 读边界派生 `E | 'unknown'` + 入口收窄」模式逐个改造 11 个 XL 枚举（先 `AppTypeEnum`、`StandardSubLevelEnum`、`DatasetTypeEnum`、`TrainingModeEnum`、`ModelTypeEnum`，再 `ChatSourceTypeEnum`，最后工作流 4 大核心枚举）
  - [ ] 清空 ESLint baseline ignores，全仓升级为 `error` 门禁防止回退
