/** 支持的数据库方言：MongoDB（生产）与 OceanBase（测试环境验证）。 */
export type DbDialect = 'mongo' | 'oceanbase';

/** 数据源角色：业务主库（main）与日志库（log）。 */
export type DbDatasource = 'main' | 'log';

/**
 * 日志数据源双态拓扑：
 * - `separate`：配置了独立 `logWriteUrl`，使用独立日志连接池；
 * - `shared`（默认）：未配置 `logWriteUrl`，透明回退复用 `main` 连接池（零重复建池）。
 */
export type DbLogMode = 'separate' | 'shared';

export type DbLogMetadata = Record<string, unknown>;

export type DbLogMethod = (message: string, metadata?: DbLogMetadata) => void;

/** 数据库底座结构化日志约定。 */
export type DbLogger = {
  debug?: DbLogMethod;
  info: DbLogMethod;
  warn: DbLogMethod;
  error: DbLogMethod;
};

export type DbOperationMetric = {
  dialect: DbDialect;
  datasource: DbDatasource;
  /** 经 `DbRuntime.resolveEffectiveDatasource` 解析后的物理承接数据源（`shared` 模式下 `log` 映射为 `main`）。 */
  effectiveDatasource?: DbDatasource;
  table?: string;
  operation: string;
  durationMs: number;
  success: boolean;
  /** 是否路由至只读副本连接池 / 从节点（用于慢查询日志与 OTel 池角色区分）。 */
  readReplica?: boolean;
};

/** 数据库底座可观测性回调（接入 Profiling / 指标上报）。 */
export type DbMetrics = {
  operationCompleted?: (metric: DbOperationMetric) => void;
};

declare const dbSessionBrand: unique symbol;

/**
 * 对业务层完全不透明的数据库事务会话令牌。
 * 业务层只允许显式透传 `DbSession` 或注册 `afterCommit`，严禁直接访问底层驱动句柄。
 */
export type DbSession = {
  readonly [dbSessionBrand]: true;
  readonly id: string;
  readonly dialect: DbDialect;
  readonly datasource: DbDatasource;
  afterCommit: (callback: () => Promise<void> | void) => void;
};

/** 仓储写方法的标准事务透传选项（跨 Mongo / OceanBase 通用）。 */
export type DbWriteOptions = {
  tx?: DbSession;
};

/** 仓储只读方法的标准事务与读副本透传选项（跨 Mongo / OceanBase 通用，不包含特定方言私有连接偏好）。 */
export type DbReadOptions = DbWriteOptions & {
  useReadReplica?: boolean;
};

/** 供事务层推导混合模式方言的最小仓储能力接口（L0 隔离，避免 `transaction.ts` 反向依赖 `container.ts`）。 */
export type DialectAwareRepoToken = {
  readonly name: string;
  readonly supportsDialect: (dialect: DbDialect) => boolean;
};

/**
 * 事务读一致性级别：`'snapshot'` 在支持的引擎上启用一致性快照隔离
 * （MongoDB `readConcern: snapshot`；OceanBase 事务级 `REPEATABLE READ` + 主库强一致）。
 */
export type DbTransactionReadConsistency = 'default' | 'snapshot';

/**
 * 事务写持久性级别：`'majority'` 要求多数节点确认提交，防止故障切主回滚已确认写入
 * （MongoDB `writeConcern: w majority`；OceanBase 主写库强一致事务 + 原生 Paxos 多数派提交）。
 */
export type DbTransactionWriteDurability = 'default' | 'majority';

/**
 * 事务超时作用范围：
 * - `'transaction'`（默认）：对整笔事务（预提交读写、回调与提交阶段）施加总预算 `timeoutMs`；
 * - `'commit'`：仅限制提交阶段（对应 MongoDB `maxCommitTimeMS`），不向预提交操作施加全程超时；
 *   Phase 1A 仅 MongoDB 支持，路由到 OceanBase 时 fail-closed 抛 `DbConfigurationError`。
 */
export type DbTransactionTimeoutScope = 'transaction' | 'commit';

/** 底层驱动事务执行器签名，由 Mongo / OceanBase 适配层在初始化 Runtime 时注入。 */
export type DbTransactionRunner = <T>(params: {
  datasource: DbDatasource;
  timeoutMs: number;
  timeoutScope?: DbTransactionTimeoutScope;
  readConsistency?: DbTransactionReadConsistency;
  writeDurability?: DbTransactionWriteDurability;
  execute: (nativeTx: unknown) => Promise<T>;
}) => Promise<T>;

export type OceanBaseExecutorResolver<TExecutor = unknown> = (params: {
  datasource: DbDatasource;
  nativeTx?: unknown;
  /** 非事务只读查询优先路由至只读副本连接池（若未配置则透明回退主写池；活跃事务内强制忽略）。 */
  useReadReplica?: boolean;
}) => TExecutor;

/** 驱动无关的 Mongo 集合描述符最小结构（避免 `types.ts` 直接耦合 `mongoose`）。 */
export type MongoCollectionDescriptor<TDoc = Record<string, unknown>> = {
  readonly name: string;
  /** 可选 Mongoose Model 注册名；缺省等同物理集合名 `name`。用于渐进迁移期避免与存量旧 Schema 抢占同名 Model。 */
  readonly modelName?: string;
  readonly datasource: DbDatasource;
  readonly _docType?: TDoc;
};

/** 由 Mongo 运行时注入的幂等 Model 绑定器，供 `MongoRepositoryBase` 在 `constructor` 中调用。 */
export type MongoModelBinder = <TDoc, TModel = unknown>(params: {
  collection: MongoCollectionDescriptor<TDoc>;
  datasource: DbDatasource;
}) => TModel;
