# Zod 枚举兜底规范与底层抽象优化设计

> 初始全仓复杂度扫描基线：commit `741026b0a1`（扫描 5,807 个 TS/TSX 文件 / 3,977 个非测试源码；不含未初始化的 `pro/` 子模块）。
> P0 落地基线曾对齐 `upstream/main`（commit `1469e5fe5c`），记录开源主仓（含 `projects/marketplace`）存量裸 `z.enum`/`z.nativeEnum` **201 文件 / 515 处**及商业版 `pro/` **10 文件 / 17 处**。
> **当前状态（已收口闭环）**：P0–P3 全部改造已合入 `upstream/main`（至 `#9148`）与 `fastgpt-pro`（至 `#1486`），全仓主仓与 `pro/` 裸 `z.enum`/`z.nativeEnum` 与纯字符串 `z.union(z.literal)` **全部归零**，临时存量基线文件已物理删除，全仓（含 `pro/**`）统一启用 `fastgpt/no-raw-zod-enum: error` 强门禁与 Pro CI 全子包增量 ESLint。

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

核心原则：**全仓禁止裸写 `z.enum(...)` / `z.nativeEnum(...)` / 纯字符串 `z.union([z.literal(...)])`，统一收口到 5 个语义化原语；保持领域 TS `enum` 纯净，在 Zod 读边界派生联合类型，由 TypeScript 编译器强制业务入口显式收窄处理。**

```
外部/DB/缓存/旧客户端输入
   │
   ├─► 读路径 / 持久化 / 响应 / 配置 / 查询过滤
   │     ├─ 字符串必有值  ──► fallbackEnum(Enum, fallback = 'unknown')      → 输出 E | 'unknown'（或安全默认态）
   │     ├─ 数字必有值    ──► fallbackNumericEnum(NumEnum, fallbackNum)     → 输出 E（安全数字成员，禁回退字符串）
   │     ├─ 可选/可缺省   ──► optionalFallbackEnum(Enum)                    → 输出 E | undefined（缺失与未知统一降级）
   │     └─ 必填+保留OAS  ──► requiredFallbackEnum(Enum, fallback)          → 缺失/非字符串报错，未知字符串回退且保留 OpenAPI required & enum
   │
   └─► 写路径高危变更 / 协议判别器 / 启动强校验（按拍板方案 A）
         └─ 不可静默降级  ──► strictEnum(Enum, { reason })                  → 配合 parseApiInput 返回 400（不报 Otel 500）
```

### 2.1 五大标准原语（已定型落地）

最终实现位于 `packages/global/common/zod/enum.ts`（遵守禁止 re-export 规范，使用方直接从 `@fastgpt/global/common/zod/enum` 导入），包含 `UNKNOWN_ENUM_VALUE` 与 5 个标准原语：

- **`fallbackEnum(values, fallback?)`**：字符串必有值回退枚举；不传 `fallback` 时在 Zod 输出层按值集合扩展 `'unknown'` 并 `.catch('unknown')`，传安全默认值时直接 `.catch(fallback)`。
- **`fallbackNumericEnum(entries, fallback)`**：数字必有值回退枚举；强制传入安全数字枚举成员作为 `fallback`，严禁回退字符串 `'unknown'`。
- **`optionalFallbackEnum(values)`**：可选/可降级枚举（同时支持字符串枚举、字符串元组与 TS 数字枚举），缺失与未知统一回退为 `undefined`。
- **`requiredFallbackEnum(values, fallback?)`**：通过 `z.string().min(1).pipe(...)` 配合 `zod-openapi` `override` 保留 `required: true` 与合法 `enum` 列表，仅对非空未知字符串降级。
- **`strictEnum(values, { reason, error? })`**：原样返回 `z.ZodEnum`，保留判别联合、`.extract()` 与 OpenAPI 能力，并由 ESLint 强制要求在调用处内联非空静态 `reason`。

---

## 3. 规范与门禁落点（单一事实源）

- **语义与业务规范**：已正式沉淀至 [代码规范 · Zod 枚举变更与历史兼容](../../code/syntax.md#zod-枚举变更与历史兼容)（原语选型、TS `enum` 纯净与入口收窄、读写分离与 fail-closed、特殊结构与跨层收敛约定）及 [DAL 设计规范 · 服务端谓词与读归一化对称](../../code/dal.md#35-服务端谓词与读归一化对称)，本文不再重复罗列。
- **静态门禁与 CI**：语法与绕过拦截已沉淀至 `scripts/eslint/noRawZodEnum.mjs` 与 `eslint.config.mjs`（全仓含 `pro/**` 按 `error` 生效，无存量基线豁免），由本地 `lint-staged`、主仓双轨 `test-fastgpt.yaml` 与 `test-fastgpt-pro.yaml`（`pnpm lint:diff --git-root pro --redact-paths`）统一执行。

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

## 6. 分期实施 TODO（全部已完成）

> 已按方案 A 完成 P0–P3 全量落地、基线清零与全仓门禁闭环：

- [x] **P0：底层基建与规范落地**
  - [x] 新增 `packages/global/common/zod/enum.ts`（`fallbackEnum`、`fallbackNumericEnum`、`optionalFallbackEnum`、`requiredFallbackEnum`、`strictEnum`）及完整单测（`packages/global/test/common/zod/enum.test.ts`，含 `zod-openapi` 与名义类型收窄验证）
  - [x] 升级 `.agents/code/syntax.md`、`.agents/code/dal.md`、`.agents/skills/system/api-development/SKILL.md` 与 `.agents/design/api/index.md` 的 Zod 枚举规范与示范
  - [x] 在 `scripts/eslint/fastgptPlugin.mjs` 与 `eslint.config.mjs` 接入 `fastgpt/no-raw-zod-enum` 门禁（`scripts/eslint/noRawZodEnum.mjs`，含纯字符串 `z.union(z.literal)` 与导入别名/解构/计算属性拦截，附 `test/eslint/noRawZodEnum.test.ts`）
  - [x] 完成商业版 `pro/` 全部 10 文件 / 17 处清零，升级 `pro/**` 为 `error` 门禁并在 `test-fastgpt-pro.yaml` 接入全 `pro/` 脱敏增量 ESLint
- [x] **P1：高爆雷读路径快速止血（37 处 `.default()` 无 `.catch()` + 持久化配置/缓存 + 5 个部分合规枚举收口 + 18 处 `z.nativeEnum` 清理）**
  - [x] 系统持久化配置（`packages/global/common/system/config/schemas/*`）与前端本地缓存/筛选（`inputDraft`、`filters/utils.ts`）全部补 `.catch()`
  - [x] 收口 5 个部分合规枚举（`ChatSourceEnum`、`TeamAuditEventList`、`DatasetSearchModeFilterValues`、`DatasetIndexScaleValues`、`VectorEngineMetricValues`）与 18 处 `z.nativeEnum`
  - [x] 完成全部 **S 级** 与 **M 级** 读路径及重复内联枚举收口
- [x] **P2：高危业务与高频领域收口（31 个 L 级）**
  - [x] 按域完成对话发布渠道、知识库检索、商业化计费（严格读写分离 + Mongo `$expr` 标量过滤）、用户权限审计（严格 fail-closed）与插件审核收口
  - [x] 完成全部数字枚举（`fallbackNumericEnum` / `optionalFallbackEnum`）与结构特殊位点（`discriminatedUnion` 外层容错 + `TrainingCountsSchema` `partialRecord`/清洗）
- [x] **P3：核心超大枚举边界治理与全仓门禁闭环（11 个 XL 级）**
  - [x] 按「TS `enum` 纯净 + 读边界派生 `E | 'unknown'` + 入口收窄」模式完成全部 11 个 XL 核心枚举改造
  - [x] 删除空 ESLint baseline 文件，全仓（主仓 + `pro/**`）升级为 `error` 门禁并补齐 `lint-staged` `.mts/.cts` 与 Pro CI 增量校验闭环
