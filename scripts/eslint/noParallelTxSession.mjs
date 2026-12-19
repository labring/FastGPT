// @ts-check

/**
 * 静态拦截同一数据库事务会话（MongoDB `ClientSession` / DAL `DbSession` / Kysely `Transaction`）
 * 内的并发读写操作，基于「事务会话来源（origin）+ 函数内控制流挂起集合」模型：
 * 1. 并发组合器：
 *    - `Promise.all` / `allSettled` / `race` / `any`：分别建模「内部能否并发」（逐分支比对共享 origin，
 *      放行单笔事务+外部请求及不同事务会话）与「返回后仍在途的事务操作」（未 `await` 的 `Promise.all`
 *      与非全量收敛的 `Promise.race` / `any` 均保留在途来源以拦截后续同会话操作）；
 *    - `batchRun` / `batchRunSettled`、`arr.forEach(...)` 与 `.map` / `.flatMap`：对内联回调与命名回调
 *      复用同一直接执行体检查，拦截立即执行事务 I/O 的闭包，放行仅构造惰性 thunk 的工厂函数；
 * 2. 集合构建器：`.push` / `.unshift` 急切收集事务 Promise；
 * 3. 控制流可达的先发后等重叠并发与未 `await` 裸调用：
 *    - 显式类型标注的别名（如 `const alias: ClientSession = session`）优先继承初始化表达式来源；
 *    - 在 `if` / `else` / `try` / `catch` / `finally` / `switch` / 循环间按可达路径传播挂起操作；
 *    - 仅对可确认为 Mongoose 惰性 `Query` 的构造/延迟 `.session()` 绑定免于立即登记为挂起操作，
 *      原生 `Collection.findOne(..., { session })` 等直接携带事务参数的调用均按已启动操作登记。
 */

export const NO_PARALLEL_TX_SESSION_MESSAGE =
  '禁止在同一数据库事务会话内并发执行读写操作（MongoDB ClientSession 与 OceanBase 单连接事务均禁止并发）。必在事务内请改为顺序 await；事务参数可选时，DAL 仓储用 this.runReadPair / runTransactionalReadPair，存量 ClientSession 用 runMongoSessionTasks（传入惰性 thunk）。';

const FAST_PATH_RE =
  /(session|tx|db|readDb|readOpts|txOpts|prepareWriteTx|mongoSessionRun|runInTransaction|withTransaction|ClientSession|DbSession|KyselyTransaction)/;

const STRICT_TX_IDENT_RE = /^(tx|clientSession|mongoSession|txOpts)$/;
const TX_PROP_KEY_RE = /^(session|tx|clientSession|mongoSession)$/;
const DB_TX_TYPE_RE = /\b(ClientSession|DbSession|KyselyTransaction)\b|\bTransaction\s*</;
const NON_DB_SESSION_TYPE_RE =
  /\b(Sandbox|Auth|Chat|Login|User|OAuth|Stripe|AgentSandbox|SessionData|SessionInfo|SessionRecord|SessionState|SessionConfig)\w*\b/i;

const PROMISE_COMBINATOR_METHODS = new Set(['all', 'allSettled', 'race', 'any']);
const NON_SETTLING_COMBINATOR_METHODS = new Set(['race', 'any']);
const BATCH_COMBINATOR_NAMES = new Set(['batchRun', 'batchRunSettled']);
const TX_WRAPPER_NAMES = new Set(['mongoSessionRun', 'runInTransaction', 'withTransaction']);
const DAL_TX_FACTORY_METHODS = new Set(['txOpts', 'readOpts', 'db', 'readDb', 'prepareWriteTx']);
const SESSION_BRIDGE_HELPERS = new Set([
  'bridgeClientSessionToDbSession',
  'bridgeDbSessionToClientSession',
  'unwrapNativeDbSession',
  'unwrapMongoSession',
  'toMongoSessionOptions',
  'startSession'
]);
const KYSELY_QUERY_BUILDER_CONSTRUCTORS = new Set([
  'selectFrom',
  'deleteFrom',
  'updateTable',
  'insertInto'
]);
const KYSELY_QUERY_TERMINALS = new Set([
  'execute',
  'executeTakeFirst',
  'executeTakeFirstOrThrow',
  'stream'
]);
const LAZY_QUERY_BUILDER_CONSTRUCTORS = new Set([
  'find',
  'findOne',
  'findById',
  'exists',
  'aggregate',
  'distinct',
  'countDocuments',
  ...KYSELY_QUERY_BUILDER_CONSTRUCTORS
]);
const LAZY_QUERY_BUILDER_MUTATORS = new Set([
  'session',
  'limit',
  'skip',
  'sort',
  'select',
  'read',
  'hint',
  'lean',
  'populate',
  'maxTimeMS',
  'collation',
  'allowDiskUse',
  'batchSize',
  'comment',
  'projection',
  'where',
  'equals',
  'group',
  'match',
  'project',
  'orderBy'
]);
const COLLECTION_AND_SYNC_BOOKKEEPING = new Set([
  'get',
  'set',
  'has',
  'delete',
  'add',
  'debug',
  'info',
  'warn',
  'error',
  'log'
]);
const NON_IO_TX_HELPERS = new Set([
  ...DAL_TX_FACTORY_METHODS,
  ...SESSION_BRIDGE_HELPERS,
  ...COLLECTION_AND_SYNC_BOOKKEEPING,
  'assertDbSession',
  'isInActiveTransaction',
  'getBridgedMongoSession',
  'isMongoTransactionConflictError',
  'afterMongoCommit',
  'afterCommit',
  'onDbSessionDispose',
  'registerManagedMongoSession',
  'registerBridgedMongoSession',
  'registerBridgedWrapperSession',
  'isBridgedWrapperSession',
  'scheduleMongoAfterCommitSync',
  'clearPendingMongoAfterCommit',
  'mongoSessionRun',
  'runInTransaction',
  'withTransaction',
  'runMongoSessionTasks',
  'runTransactionalReadPair',
  'runReadPair',
  'startTransaction',
  'commitTransaction',
  'abortTransaction',
  'endSession',
  'inTransaction',
  'hasEnded'
]);

const ANONYMOUS_TX_ORIGIN = '__tx__';

/** @param {string | null} typeText */
const isDirectDbTxType = (typeText) =>
  Boolean(typeText && !typeText.includes('=>') && DB_TX_TYPE_RE.test(typeText));

/** @param {string | null} typeText */
const isDirectNonDbSessionType = (typeText) =>
  Boolean(typeText && !typeText.includes('=>') && NON_DB_SESSION_TYPE_RE.test(typeText));

/**
 * @param {import('typescript').Node} node
 * @param {import('typescript')} ts
 */
const isNullOrUndefinedExpr = (node, ts) => {
  if (node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  return false;
};

/**
 * @param {import('typescript').Node} node
 * @param {import('typescript')} ts
 */
const isFunctionLikeNode = (node, ts) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node);

/**
 * @param {import('typescript').Node} node
 * @param {import('typescript')} ts
 */
const isAsyncFunction = (node, ts) =>
  isFunctionLikeNode(node, ts) &&
  Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword));

/**
 * @param {import('typescript').Expression} expr
 * @param {import('typescript')} ts
 * @returns {string | null}
 */
const getCalleeName = (expr, ts) => {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
};

/**
 * @param {import('typescript').CallExpression} call
 * @param {import('typescript')} ts
 * @returns {'all' | 'allSettled' | 'race' | 'any' | null}
 */
const getPromiseCombinatorKind = (call, ts) => {
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'Promise' &&
    PROMISE_COMBINATOR_METHODS.has(call.expression.name.text)
  ) {
    return /** @type {'all' | 'allSettled' | 'race' | 'any'} */ (call.expression.name.text);
  }
  return null;
};

/**
 * 向上剥离括号、非空断言和类型断言。
 *
 * @param {import('typescript').Node} node
 * @param {import('typescript')} ts
 */
const unwrapTransparentExpr = (node, ts) => {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
};

/**
 * 获取链式调用/属性访问最左侧的根标识符（如 `query.lean()` -> `query`）。
 *
 * @param {import('typescript').Expression} expr
 * @param {import('typescript')} ts
 * @returns {string | null}
 */
const getRootIdentifierName = (expr, ts) => {
  let cur = unwrapTransparentExpr(expr, ts);
  while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur)) {
    cur = unwrapTransparentExpr(cur.expression, ts);
  }
  return ts.isIdentifier(cur) ? cur.text : null;
};

/**
 * @param {import('typescript').Expression} expr
 * @param {import('typescript')} ts
 */
const isPrepareWriteTxCall = (expr, ts) => {
  const unwrapped = unwrapTransparentExpr(expr, ts);
  return (
    ts.isCallExpression(unwrapped) &&
    ts.isPropertyAccessExpression(unwrapped.expression) &&
    unwrapped.expression.name.text === 'prepareWriteTx'
  );
};

/**
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {import('typescript')} ts
 */
const isNewTransactionCallback = (fn, ts) => {
  const parent = fn.parent;
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[0] !== fn) {
    return false;
  }
  const calleeName = getCalleeName(parent.expression, ts);
  if (calleeName && TX_WRAPPER_NAMES.has(calleeName)) {
    return true;
  }
  if (
    calleeName === 'execute' &&
    ts.isPropertyAccessExpression(parent.expression) &&
    ts.isCallExpression(parent.expression.expression) &&
    getCalleeName(parent.expression.expression.expression, ts) === 'transaction'
  ) {
    return true;
  }
  return false;
};

/**
 * @param {import('typescript').TypeNode | undefined} typeNode
 * @param {string} propName
 * @param {import('typescript').SourceFile} sf
 * @param {import('typescript')} ts
 * @returns {string | null}
 */
const findPropertyTypeText = (typeNode, propName, sf, ts) => {
  if (!typeNode) return null;
  if (ts.isTypeLiteralNode(typeNode)) {
    for (const member of typeNode.members) {
      if (
        ts.isPropertySignature(member) &&
        member.name &&
        ((ts.isIdentifier(member.name) && member.name.text === propName) ||
          (ts.isStringLiteral(member.name) && member.name.text === propName))
      ) {
        return member.type ? member.type.getText(sf) : null;
      }
    }
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    for (const part of typeNode.types) {
      const found = findPropertyTypeText(part, propName, sf, ts);
      if (found) return found;
    }
  }
  return null;
};

/**
 * @param {import('typescript').Identifier} ident
 * @param {import('typescript')} ts
 */
const isStandaloneOrSessionValueUse = (ident, ts) => {
  const parent = ident.parent;
  if (!parent) return true;
  if (ts.isPropertyAccessExpression(parent)) {
    if (parent.name === ident) return false;
    if (ident.text === 'session') return false;
    return true;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === ident) return false;
  if (ts.isTypeReferenceNode(parent)) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === ident) return false;
  if (ts.isParameter(parent) && parent.name === ident) return false;
  if (ts.isBindingElement(parent) && parent.name === ident) return false;
  return true;
};

/**
 * @param {Set<string>} target
 * @param {Iterable<string>} source
 */
const addAll = (target, source) => {
  for (const item of source) target.add(item);
};

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
const setsIntersect = (a, b) => {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
};

/**
 * @param {Map<string, Set<string>>} map
 * @returns {Map<string, Set<string>>}
 */
const clonePendingMap = (map) => {
  /** @type {Map<string, Set<string>>} */
  const copy = new Map();
  for (const [k, v] of map) copy.set(k, new Set(v));
  return copy;
};

/**
 * @param {Map<string, Set<string>>} a
 * @param {Map<string, Set<string>>} b
 * @returns {Map<string, Set<string>>}
 */
const unionPendingMaps = (a, b) => {
  const out = clonePendingMap(a);
  for (const [k, v] of b) {
    const existing = out.get(k);
    if (existing) {
      addAll(existing, v);
    } else {
      out.set(k, new Set(v));
    }
  }
  return out;
};

/**
 * @typedef {{
 *   parent: Scope | null;
 *   isFunctionBoundary: boolean;
 *   declaredLocals: Set<string>;
 *   txCarriers: Map<string, Set<string>>;
 *   writeTxHandles: Set<string>;
 *   writeTxRunFns: Set<string>;
 *   txIoClosures: Map<string, Set<string>>;
 *   lazyQueryBuilders: Set<string>;
 *   excludedNonDbSessions: Set<string>;
 *   pendingTxOps: Map<string, Set<string>>;
 *   nonSettlingPendingVars: Set<string>;
 *   reportedNodes: Set<import('typescript').Node>;
 * }} Scope
 */

/**
 * @param {Scope | null} parent
 * @param {{
 *   isFunctionBoundary?: boolean;
 *   pendingTxOps?: Map<string, Set<string>>;
 *   nonSettlingPendingVars?: Set<string>;
 * }} [opts]
 * @returns {Scope}
 */
const createScope = (parent, opts = {}) => ({
  parent,
  isFunctionBoundary: Boolean(opts.isFunctionBoundary),
  declaredLocals: new Set(),
  txCarriers: new Map(),
  writeTxHandles: new Set(),
  writeTxRunFns: new Set(),
  txIoClosures: new Map(),
  lazyQueryBuilders: new Set(),
  excludedNonDbSessions: new Set(),
  pendingTxOps: opts.pendingTxOps
    ? clonePendingMap(opts.pendingTxOps)
    : opts.isFunctionBoundary || !parent
      ? new Map()
      : clonePendingMap(parent.pendingTxOps),
  nonSettlingPendingVars: opts.nonSettlingPendingVars
    ? new Set(opts.nonSettlingPendingVars)
    : opts.isFunctionBoundary || !parent
      ? new Set()
      : new Set(parent.nonSettlingPendingVars),
  reportedNodes: parent ? parent.reportedNodes : new Set()
});

/**
 * @param {Scope | null} scope
 * @param {string} name
 * @param {'handle' | 'runFn'} kind
 */
const hasWriteTxBinding = (scope, name, kind) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    const set = kind === 'handle' ? cur.writeTxHandles : cur.writeTxRunFns;
    if (set.has(name)) return true;
    if (cur.declaredLocals.has(name)) return false;
    cur = cur.parent;
  }
  return false;
};

/**
 * @param {import('typescript').Expression} expr
 * @param {Scope | null} scope
 * @param {import('typescript')} ts
 */
const isWriteTxHandleExpr = (expr, scope, ts) => {
  const unwrapped = unwrapTransparentExpr(expr, ts);
  if (isPrepareWriteTxCall(unwrapped, ts)) return true;
  return ts.isIdentifier(unwrapped) && hasWriteTxBinding(scope, unwrapped.text, 'handle');
};

/**
 * @param {import('typescript').Expression} expr
 * @param {Scope | null} scope
 * @param {import('typescript')} ts
 */
const isWriteTxRunFnExpr = (expr, scope, ts) => {
  const unwrapped = unwrapTransparentExpr(expr, ts);
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    unwrapped.name.text === 'run' &&
    isWriteTxHandleExpr(unwrapped.expression, scope, ts)
  ) {
    return true;
  }
  return ts.isIdentifier(unwrapped) && hasWriteTxBinding(scope, unwrapped.text, 'runFn');
};

/**
 * 若 `fn` 是 `prepareWriteTx(...)` 派生句柄（含直接链式、变量别名、一步/两步解构 `run`）的回调，
 * 返回该回调 `(exec, activeTx)` 共享的事务来源集合；外传 `tx` 时继承原事务来源，隐式事务时分配本次回调独享的单一来源。
 * 非 `prepareWriteTx` 回调返回 `null`（不误伤无关对象的 `.run`）。
 *
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {Scope | null} parentScope
 * @param {import('typescript')} ts
 * @returns {Set<string> | null}
 */
const getPrepareWriteTxCallbackOrigins = (fn, parentScope, ts) => {
  /** @type {import('typescript').Node} */
  let argNode = fn;
  while (
    argNode.parent &&
    (ts.isParenthesizedExpression(argNode.parent) ||
      ts.isAsExpression(argNode.parent) ||
      ts.isSatisfiesExpression(argNode.parent))
  ) {
    argNode = argNode.parent;
  }
  const parent = argNode.parent;
  if (
    !parent ||
    !ts.isCallExpression(parent) ||
    parent.arguments[0] !== argNode ||
    !isWriteTxRunFnExpr(parent.expression, parentScope, ts)
  ) {
    return null;
  }

  const expr = unwrapTransparentExpr(parent.expression, ts);
  const originSource =
    ts.isPropertyAccessExpression(expr) && expr.name.text === 'run'
      ? unwrapTransparentExpr(expr.expression, ts)
      : expr;
  const inheritedOrigins = parentScope
    ? collectTxOrigins(originSource, parentScope, ts, { enterCallbacks: false, skipAwaited: true })
    : new Set();

  if (inheritedOrigins.size > 0) {
    return new Set(inheritedOrigins);
  }
  const firstIdentParam = fn.parameters.find((p) => ts.isIdentifier(p.name));
  const implicitOrigin =
    firstIdentParam && ts.isIdentifier(firstIdentParam.name)
      ? firstIdentParam.name.text
      : ANONYMOUS_TX_ORIGIN;
  return new Set([implicitOrigin]);
};

/**
 * @param {Scope} scope
 * @param {string} name
 */
const isExcludedNonDbSession = (scope, name) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.excludedNonDbSessions.has(name)) return true;
    if (cur.txCarriers.has(name) || cur.txIoClosures.has(name)) return false;
    cur = cur.parent;
  }
  return false;
};

/**
 * @param {Scope} scope
 * @param {string} name
 * @param {Set<string>} [shadowedNames]
 * @returns {Set<string> | null}
 */
const getTxCarrierOrigins = (scope, name, shadowedNames) => {
  if (shadowedNames?.has(name)) return null;
  if (scope.pendingTxOps.has(name)) return scope.pendingTxOps.get(name) ?? null;
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    const origins = cur.txCarriers.get(name);
    if (origins) return origins;
    if (cur.excludedNonDbSessions.has(name)) return null;
    cur = cur.parent;
  }
  return null;
};

/**
 * @param {Scope} scope
 * @param {string} name
 * @param {Set<string>} [shadowedNames]
 * @returns {Set<string> | null}
 */
const getTxIoClosureOrigins = (scope, name, shadowedNames) => {
  if (shadowedNames?.has(name)) return null;
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    const origins = cur.txIoClosures.get(name);
    if (origins) return origins;
    if (cur.excludedNonDbSessions.has(name)) return null;
    cur = cur.parent;
  }
  return null;
};

/**
 * @param {Scope} scope
 * @param {string} name
 */
const isLazyQueryBuilder = (scope, name) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.lazyQueryBuilders.has(name)) return true;
    cur = cur.parent;
  }
  return false;
};

/**
 * 仅当 `name` 是在当前函数内声明的局部查询变量时，才将其在所属作用域标记为 txCarrier。
 * 这样 `query.session(session)` 会标记局部变量 `query`，而 `Model.findOne().session(session)` 绝不会误染 `Model`。
 *
 * @param {Scope} scope
 * @param {string} name
 * @param {Set<string>} origins
 */
const markLocalQueryCarrier = (scope, name, origins) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.declaredLocals.has(name) || cur.lazyQueryBuilders.has(name)) {
      const existing = cur.txCarriers.get(name);
      if (existing) {
        addAll(existing, origins);
      } else {
        cur.txCarriers.set(name, new Set(origins));
      }
      return;
    }
    if (cur.isFunctionBoundary) return;
    cur = cur.parent;
  }
};

/**
 * 检查当前函数内是否有与 `origins` 共享同一事务来源的挂起操作（排除正在被本次 `await` 消费的变量集合）。
 *
 * @param {Scope} scope
 * @param {Set<string>} origins
 * @param {Set<string> | null} [ignoreVarNames]
 */
const hasOverlappingPendingTxOp = (scope, origins, ignoreVarNames = null) => {
  if (origins.size === 0 || scope.pendingTxOps.size === 0) return false;
  for (const [pendingName, pendingOrigins] of scope.pendingTxOps) {
    if (ignoreVarNames?.has(pendingName)) continue;
    if (setsIntersect(pendingOrigins, origins)) return true;
  }
  return false;
};

/**
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const collectParamNames = (fn, ts) => {
  /** @type {Set<string>} */
  const names = new Set();
  /** @param {import('typescript').BindingName} binding */
  const collectBinding = (binding) => {
    if (ts.isIdentifier(binding)) {
      names.add(binding.text);
    } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
      for (const el of binding.elements) {
        if (ts.isBindingElement(el)) collectBinding(el.name);
      }
    }
  };
  for (const param of fn.parameters) {
    collectBinding(param.name);
  }
  return names;
};

/**
 * 收集表达式引用的全部事务会话来源（origin 集合）。
 *
 * @param {import('typescript').Node} root
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @param {{
 *   enterCallbacks: boolean;
 *   ignoreNewTxCallbacks?: boolean;
 *   skipAwaited?: boolean;
 *   includeClosureRefs?: boolean;
 * }} opts
 * @returns {Set<string>}
 */
const collectTxOrigins = (root, scope, ts, opts) => {
  /** @type {Set<string>} */
  const origins = new Set();

  /**
   * @param {import('typescript').Node} node
   * @param {Set<string>} shadowed
   */
  const visit = (node, shadowed) => {
    if (!node || ts.isTypeNode(node)) return;
    if (opts.skipAwaited && ts.isAwaitExpression(node)) return;
    if (opts.skipAwaited && ts.isConditionalExpression(node)) {
      visit(node.whenTrue, shadowed);
      visit(node.whenFalse, shadowed);
      return;
    }

    if (isFunctionLikeNode(node, ts) && node !== root) {
      if (!opts.enterCallbacks) return;
      const fn = /** @type {import('typescript').FunctionLikeDeclaration} */ (node);
      const nextShadowed = new Set(shadowed);
      for (const p of collectParamNames(fn, ts)) nextShadowed.add(p);
      if (fn.body) visit(fn.body, nextShadowed);
      return;
    }

    if (ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression, ts);
      if (calleeName && COLLECTION_AND_SYNC_BOOKKEEPING.has(calleeName) && !opts.enterCallbacks) {
        return;
      }

      // 调用会直接执行外层事务 I/O 的局部闭包（如 `find(skillId)`、`update(id)`）
      if (ts.isIdentifier(node.expression)) {
        const closureOrigins = getTxIoClosureOrigins(scope, node.expression.text, shadowed);
        if (closureOrigins) addAll(origins, closureOrigins);
      }

      // `query.session(s)` 链式调用（排除 `.session(null)` / `.session(undefined)`）
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'session'
      ) {
        const arg = node.arguments[0];
        if (arg && !isNullOrUndefinedExpr(arg, ts)) {
          if (ts.isIdentifier(arg) && shadowed.has(arg.text)) {
            return;
          }
          const argOrigins = collectTxOrigins(arg, scope, ts, {
            enterCallbacks: false,
            skipAwaited: opts.skipAwaited
          });
          if (argOrigins.size > 0) {
            addAll(origins, argOrigins);
          } else {
            origins.add(ts.isIdentifier(arg) ? arg.text : ANONYMOUS_TX_ORIGIN);
          }
          visit(node.expression.expression, shadowed);
          return;
        }
      }

      // DAL `this.txOpts(tx)` / `this.db(tx)` / `this.readDb({ tx })` / `this.readOpts({ tx })`
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        DAL_TX_FACTORY_METHODS.has(node.expression.name.text)
      ) {
        const methodName = node.expression.name.text;
        for (const arg of node.arguments) {
          if (
            (methodName === 'txOpts' || methodName === 'db' || methodName === 'prepareWriteTx') &&
            !isNullOrUndefinedExpr(arg, ts)
          ) {
            if (ts.isIdentifier(arg) && shadowed.has(arg.text)) continue;
            const before = origins.size;
            visit(arg, shadowed);
            if (origins.size === before) {
              origins.add(ts.isIdentifier(arg) ? arg.text : ANONYMOUS_TX_ORIGIN);
            }
          } else {
            visit(arg, shadowed);
          }
        }
        return;
      }
    }

    // 对象字面量属性 `{ session }`, `{ session: s }`, `{ tx }`, `{ tx: t }`
    if (ts.isShorthandPropertyAssignment(node) && TX_PROP_KEY_RE.test(node.name.text)) {
      const name = node.name.text;
      if (!shadowed.has(name) && !isExcludedNonDbSession(scope, name)) {
        const mapped = getTxCarrierOrigins(scope, name, shadowed);
        if (mapped) addAll(origins, mapped);
        else origins.add(name);
      }
      return;
    }
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      TX_PROP_KEY_RE.test(node.name.text)
    ) {
      if (!isNullOrUndefinedExpr(node.initializer, ts)) {
        if (ts.isIdentifier(node.initializer)) {
          const valName = node.initializer.text;
          if (!shadowed.has(valName) && !isExcludedNonDbSession(scope, valName)) {
            const mapped = getTxCarrierOrigins(scope, valName, shadowed);
            if (mapped) addAll(origins, mapped);
            else origins.add(valName);
          }
        } else {
          const before = origins.size;
          visit(node.initializer, shadowed);
          if (origins.size === before) origins.add(ANONYMOUS_TX_ORIGIN);
        }
      }
      return;
    }

    // 属性访问 `options.tx` / `params.clientSession` / `params.mongoSession`
    if (
      ts.isPropertyAccessExpression(node) &&
      /^(tx|clientSession|mongoSession)$/.test(node.name.text)
    ) {
      origins.add(node.name.text);
      return;
    }

    if (ts.isIdentifier(node) && isStandaloneOrSessionValueUse(node, ts)) {
      const name = node.text;
      const carrierOrigins = getTxCarrierOrigins(scope, name, shadowed);
      if (carrierOrigins) {
        addAll(origins, carrierOrigins);
        return;
      }
      if (opts.includeClosureRefs) {
        const closureOrigins = getTxIoClosureOrigins(scope, name, shadowed);
        if (closureOrigins) {
          addAll(origins, closureOrigins);
          return;
        }
      }
      if (
        (STRICT_TX_IDENT_RE.test(name) || name === 'session') &&
        !shadowed.has(name) &&
        !isExcludedNonDbSession(scope, name)
      ) {
        origins.add(name);
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, shadowed));
  };

  visit(root, new Set());
  return origins;
};

/**
 * 判断调用是否是链式调用的最外层（如 `Model.find().session(s).lean()` 仅检查最外层 `.lean()`）。
 *
 * @param {import('typescript').CallExpression} call
 * @param {import('typescript')} ts
 */
const isOutermostChainedCall = (call, ts) => {
  const parent = call.parent;
  return !(
    parent &&
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === call &&
    parent.parent &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent
  );
};

/**
 * 沿接收者调用链检查是否从指定查询构造器起点发起，且整条链中未经过任何 Kysely 执行终结方法（如 `.execute()`）。
 * 若中间已调用 `.execute()` / `.executeTakeFirst()` / `.executeTakeFirstOrThrow()` / `.stream()`，
 * 即使后续再链 `.then()` / `.catch()` / `.finally()` 也不再属于惰性构造，必须保留事务 I/O 跟踪。
 *
 * @param {import('typescript').CallExpression} call
 * @param {ReadonlySet<string>} constructors
 * @param {import('typescript')} ts
 */
const isUnexecutedQueryBuilderChain = (call, constructors, ts) => {
  /** @type {import('typescript').Node} */
  let cur = call;
  while (ts.isCallExpression(cur)) {
    const name = getCalleeName(cur.expression, ts);
    if (name && KYSELY_QUERY_TERMINALS.has(name)) return false;
    if (name && constructors.has(name)) return true;
    if (ts.isPropertyAccessExpression(cur.expression)) {
      cur = unwrapTransparentExpr(cur.expression.expression, ts);
    } else {
      break;
    }
  }
  return false;
};

/**
 * 判断调用链是否为可确认的 Mongoose/Kysely 惰性查询构建器构造（不立即发送 I/O）：
 * - 构造阶段尚未携带事务会话（如 `const q = MongoUser.findOne(filter)`）；
 * - 或链尾显式调用 `.session(s)`（原生 MongoDB `Collection.findOne` 返回 Promise 无 `.session()` 方法）；
 * - 或从 Kysely `selectFrom` / `deleteFrom` / `updateTable` / `insertInto` 发起且整条调用链尚未调用任何执行终结方法。
 *
 * 原生 `col.findOne(filter, { session })` / `col.countDocuments(..., { session })` 及已调用 `.execute()` 的 Kysely 链
 * 不满足此条件，会按已启动的事务操作登记到 `pendingTxOps`。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 */
const isProvablyLazyQueryBuilderInit = (call, scope, ts) => {
  const calleeName = getCalleeName(call.expression, ts);
  if (ts.isPropertyAccessExpression(call.expression) && calleeName === 'session') {
    return true;
  }
  if (isUnexecutedQueryBuilderChain(call, KYSELY_QUERY_BUILDER_CONSTRUCTORS, ts)) {
    return true;
  }
  if (calleeName && LAZY_QUERY_BUILDER_CONSTRUCTORS.has(calleeName)) {
    const origins = collectTxOrigins(call, scope, ts, {
      enterCallbacks: false,
      skipAwaited: true
    });
    return origins.size === 0;
  }
  return false;
};

/**
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 */
const isLazyQueryMutatorCall = (call, scope, ts) => {
  if (!ts.isPropertyAccessExpression(call.expression)) return false;
  const calleeName = call.expression.name.text;
  if (calleeName === 'session') return true;
  if (!LAZY_QUERY_BUILDER_MUTATORS.has(calleeName) || calleeName === 'lean') return false;
  const receiver = unwrapTransparentExpr(call.expression.expression, ts);
  return ts.isIdentifier(receiver) && isLazyQueryBuilder(scope, receiver.text);
};

/**
 * 获取事务 I/O 调用的事务来源集合；若非事务 I/O 调用则返回空集合。
 * 注意：Promise 组合器由独立的「内部并发」与「在途来源」逻辑分别建模，不在此返回。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const getTxIoOperationOrigins = (call, scope, ts) => {
  if (!isOutermostChainedCall(call, ts)) return new Set();

  const calleeName = getCalleeName(call.expression, ts);
  if (calleeName && NON_IO_TX_HELPERS.has(calleeName)) return new Set();

  if (getPromiseCombinatorKind(call, ts)) return new Set();

  // `session.<lifecycle>()` 属于会话控制方法
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'session'
  ) {
    return new Set();
  }

  if (isLazyQueryMutatorCall(call, scope, ts)) return new Set();

  return collectTxOrigins(call, scope, ts, { enterCallbacks: false, skipAwaited: true });
};

/**
 * 提取 `Promise.all` / `allSettled` / `race` / `any` 启动后仍在途的事务来源集合（不关心内部有几支并发）。
 * 例如 `Promise.all([writeA({ session }), fetchMetadata()])` 内部合法，但未 `await` 前（或 `Promise.race` 返回后）
 * 仍有一笔关于 `session` 的在途写操作。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const getPromiseCombinatorInFlightOrigins = (call, scope, ts) => {
  const firstArg = call.arguments[0];
  if (!firstArg) return new Set();
  const unwrapped = unwrapTransparentExpr(firstArg, ts);

  if (ts.isArrayLiteralExpression(unwrapped)) {
    /** @type {Set<string>} */
    const inFlight = new Set();
    for (const element of unwrapped.elements) {
      const target = ts.isSpreadElement(element) ? element.expression : element;
      const elUnwrapped = unwrapTransparentExpr(target, ts);
      // 传入惰性函数字面量本身不会启动执行
      if (isFunctionLikeNode(elUnwrapped, ts)) continue;
      addAll(
        inFlight,
        collectTxOrigins(elUnwrapped, scope, ts, {
          enterCallbacks: true,
          ignoreNewTxCallbacks: true,
          includeClosureRefs: true
        })
      );
    }
    return inFlight;
  }

  return collectTxOrigins(unwrapped, scope, ts, {
    enterCallbacks: true,
    ignoreNewTxCallbacks: true,
    includeClosureRefs: true
  });
};

/**
 * 提取 `Promise.race` / `Promise.any` 中**尚未由具名 pending 变量跟踪**的在途事务来源：
 * - 若分支是已登记在 `scope.pendingTxOps` 中且未被本次赋值覆写的具名标识符
 *   （如 `const op = write({ session }); await Promise.race([op, delay(10)])`），
 *   它已由 `op` 自身跟踪（跳过 `await op` 时仍报错，显式 `await op` 后则正确解除挂起）；
 * - 若该具名变量正被本次赋值覆写（如 `op = Promise.race([op, timeout])`），原 Promise 引用已丢失，
 *   必须保留其在途来源并标记不可由 `await op` 清除；
 * - 对匿名内联事务分支或动态参数同样收集不可由单独 `await` 清除的来源。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @param {string | null} [overwrittenVarName]
 * @returns {Set<string>}
 */
const getUntrackedCombinatorInFlightOrigins = (call, scope, ts, overwrittenVarName = null) => {
  const firstArg = call.arguments[0];
  if (!firstArg) return new Set();
  const unwrapped = unwrapTransparentExpr(firstArg, ts);

  if (ts.isArrayLiteralExpression(unwrapped)) {
    /** @type {Set<string>} */
    const untracked = new Set();
    for (const element of unwrapped.elements) {
      if (ts.isSpreadElement(element)) {
        addAll(
          untracked,
          collectTxOrigins(element.expression, scope, ts, {
            enterCallbacks: true,
            ignoreNewTxCallbacks: true,
            includeClosureRefs: true
          })
        );
        continue;
      }
      const elUnwrapped = unwrapTransparentExpr(element, ts);
      if (isFunctionLikeNode(elUnwrapped, ts)) continue;
      if (
        ts.isIdentifier(elUnwrapped) &&
        scope.pendingTxOps.has(elUnwrapped.text) &&
        elUnwrapped.text !== overwrittenVarName
      ) {
        continue;
      }
      addAll(
        untracked,
        collectTxOrigins(elUnwrapped, scope, ts, {
          enterCallbacks: true,
          ignoreNewTxCallbacks: true,
          includeClosureRefs: true
        })
      );
    }
    return untracked;
  }

  return collectTxOrigins(unwrapped, scope, ts, {
    enterCallbacks: true,
    ignoreNewTxCallbacks: true,
    includeClosureRefs: true
  });
};

/**
 * 判断表达式是否为一个会因 `await` 或 `async` 函数返回而触发 `.then()` 执行的惰性 Mongoose Query thenable
 * （支持沿三元/逻辑分支展开，排除惰性 thunk 工厂 `() => ...` 与普通配置对象字面量 `{ ... }`）。
 *
 * @param {import('typescript').Expression} expr
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const getThenableQueryExecutionOrigins = (expr, scope, ts) => {
  const unwrapped = unwrapTransparentExpr(expr, ts);
  if (isFunctionLikeNode(unwrapped, ts) || ts.isObjectLiteralExpression(unwrapped)) {
    return new Set();
  }
  if (ts.isConditionalExpression(unwrapped)) {
    const out = getThenableQueryExecutionOrigins(unwrapped.whenTrue, scope, ts);
    addAll(out, getThenableQueryExecutionOrigins(unwrapped.whenFalse, scope, ts));
    return out;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    (unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    const out = getThenableQueryExecutionOrigins(unwrapped.left, scope, ts);
    addAll(out, getThenableQueryExecutionOrigins(unwrapped.right, scope, ts));
    return out;
  }
  if (ts.isIdentifier(unwrapped) && isLazyQueryBuilder(scope, unwrapped.text)) {
    return new Set(getTxCarrierOrigins(scope, unwrapped.text) ?? []);
  }
  if (
    ts.isCallExpression(unwrapped) &&
    (isProvablyLazyQueryBuilderInit(unwrapped, scope, ts) ||
      isLazyQueryMutatorCall(unwrapped, scope, ts) ||
      isUnexecutedQueryBuilderChain(unwrapped, LAZY_QUERY_BUILDER_CONSTRUCTORS, ts))
  ) {
    return collectTxOrigins(unwrapped, scope, ts, { enterCallbacks: false, skipAwaited: true });
  }
  return new Set();
};

/**
 * 统一检查函数（内联回调或命名闭包）的**直接执行体**是否会立即发起使用外层事务会话的数据库 I/O。
 * 不深入嵌套返回函数（如 `const makeTask = (id) => () => write({ id, session })` 只构造惰性 thunk，
 * 不启动任何数据库写入，因此返回空集合；内联与命名回调保持 100% 一致）；
 * 但若函数内直接 `await` 或由 `async` 函数返回 Mongoose Query thenable（如 `async id => Model.findById(id).session(session)`），
 * 运行时会立即触发 `Query.then()` 执行查询，因此计入直接事务 I/O。
 *
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {Scope} outerScope
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const collectDirectFnTxIoOrigins = (fn, outerScope, ts) => {
  /** @type {Set<string>} */
  const ioOrigins = new Set();
  if (!fn.body) return ioOrigins;

  const fnIsAsync = isAsyncFunction(fn, ts);
  const paramNames = collectParamNames(fn, ts);
  // 若函数显式声明了自己的 session/tx 参数，则是否携带外层事务由调用实参决定，不无条件视为外层闭包
  for (const p of paramNames) {
    if (TX_PROP_KEY_RE.test(p)) return ioOrigins;
  }

  const cbScope = createScope(outerScope, { isFunctionBoundary: true });
  for (const p of paramNames) {
    cbScope.declaredLocals.add(p);
    if (!STRICT_TX_IDENT_RE.test(p)) cbScope.excludedNonDbSessions.add(p);
  }

  /** @param {import('typescript').Node} node */
  const walk = (node) => {
    if (!node || ts.isTypeNode(node)) return;
    // 关键：不跨入嵌套返回函数/内部 thunk，避免把 `id => () => write({ id, session })` 误判为直接执行写入
    if (isFunctionLikeNode(node, ts) && node !== fn) return;

    if (ts.isAwaitExpression(node)) {
      addAll(ioOrigins, getThenableQueryExecutionOrigins(node.expression, cbScope, ts));
    }

    if (fnIsAsync && ts.isReturnStatement(node) && node.expression) {
      addAll(ioOrigins, getThenableQueryExecutionOrigins(node.expression, cbScope, ts));
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const varName = node.name.text;
      cbScope.declaredLocals.add(varName);
      if (node.initializer) {
        walk(node.initializer);
        const unwrapped = unwrapTransparentExpr(node.initializer, ts);
        if (!ts.isAwaitExpression(unwrapped) && !isFunctionLikeNode(unwrapped, ts)) {
          if (ts.isCallExpression(unwrapped) && isProvablyLazyQueryBuilderInit(unwrapped, cbScope, ts)) {
            cbScope.lazyQueryBuilders.add(varName);
          }
          const origins = collectTxOrigins(unwrapped, cbScope, ts, {
            enterCallbacks: false,
            skipAwaited: true
          });
          if (origins.size > 0) cbScope.txCarriers.set(varName, origins);
        }
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      // 跟踪直接体内的 `query.session(session)` 延迟绑定（如 `folder.ts` 中的 `find`）
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'session'
      ) {
        const arg = node.arguments[0];
        const receiver = unwrapTransparentExpr(node.expression.expression, ts);
        if (arg && !isNullOrUndefinedExpr(arg, ts) && ts.isIdentifier(receiver)) {
          const argOrigins = collectTxOrigins(arg, cbScope, ts, {
            enterCallbacks: false,
            skipAwaited: true
          });
          if (argOrigins.size > 0) {
            markLocalQueryCarrier(cbScope, receiver.text, argOrigins);
          }
        }
      }

      if (getPromiseCombinatorKind(node, ts)) {
        addAll(ioOrigins, getPromiseCombinatorInFlightOrigins(node, cbScope, ts));
      } else {
        addAll(ioOrigins, getTxIoOperationOrigins(node, cbScope, ts));
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(fn.body);
  // 简写异步箭头函数（如 `async id => Model.findById(id).session(session)`）隐式返回表达式并立刻触发 Query.then()
  if (fnIsAsync && !ts.isBlock(fn.body)) {
    addAll(ioOrigins, getThenableQueryExecutionOrigins(fn.body, cbScope, ts));
  }
  return ioOrigins;
};

/**
 * 检查 `Promise.all` / `allSettled` / `race` / `any` 内部是否在同一事务会话上并发了多个分支。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @returns {boolean}
 */
const isPromiseCombinatorConcurrentOnSameTx = (call, scope, ts) => {
  const firstArg = call.arguments[0];
  if (!firstArg) return false;
  const unwrapped = unwrapTransparentExpr(firstArg, ts);

  if (ts.isArrayLiteralExpression(unwrapped)) {
    /** @type {Set<string>} */
    const seenOrigins = new Set();
    for (const element of unwrapped.elements) {
      if (ts.isSpreadElement(element)) {
        const spreadOrigins = collectTxOrigins(element.expression, scope, ts, {
          enterCallbacks: true,
          ignoreNewTxCallbacks: true,
          includeClosureRefs: true
        });
        if (spreadOrigins.size > 0) return true;
        continue;
      }
      const elUnwrapped = unwrapTransparentExpr(element, ts);
      if (isFunctionLikeNode(elUnwrapped, ts)) continue;
      const branchOrigins = collectTxOrigins(elUnwrapped, scope, ts, {
        enterCallbacks: true,
        ignoreNewTxCallbacks: true,
        includeClosureRefs: true
      });
      if (setsIntersect(seenOrigins, branchOrigins)) {
        return true;
      }
      addAll(seenOrigins, branchOrigins);
    }
    return false;
  }

  const argOrigins = collectTxOrigins(unwrapped, scope, ts, {
    enterCallbacks: true,
    ignoreNewTxCallbacks: true,
    includeClosureRefs: true
  });
  return argOrigins.size > 0;
};

/**
 * 在源码中查找所有违反“同一事务会话禁止并发读写”的节点位置。
 *
 * @param {{ filePath: string; content: string; ts: import('typescript') }} params
 * @returns {Array<{ loc: { start: { line: number; column: number }; end: { line: number; column: number } }; message: string }>}
 */
export const findParallelTxSessionViolations = ({ filePath, content, ts }) => {
  if (!FAST_PATH_RE.test(content)) return [];

  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  /** @type {Array<{ loc: { start: { line: number; column: number }; end: { line: number; column: number } }; message: string }>} */
  const violations = [];

  /** @param {import('typescript').Node} node @param {Scope} scope @param {string} [message] */
  const report = (node, scope, message = NO_PARALLEL_TX_SESSION_MESSAGE) => {
    if (scope.reportedNodes.has(node)) return;
    scope.reportedNodes.add(node);
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const end = sf.getLineAndCharacterOfPosition(node.getEnd());
    violations.push({
      loc: {
        start: { line: start.line + 1, column: start.character },
        end: { line: end.line + 1, column: end.character }
      },
      message
    });
  };

  /**
   * @param {import('typescript').FunctionLikeDeclaration} fn
   * @param {Scope} fnScope
   */
  const seedFunctionParams = (fn, fnScope) => {
    const newTxCb = isNewTransactionCallback(fn, ts);
    const prepareWriteTxOrigins = getPrepareWriteTxCallbackOrigins(fn, fnScope.parent, ts);
    fn.parameters.forEach((param, index) => {
      const paramTypeText = param.type ? param.type.getText(sf) : null;

      if (ts.isIdentifier(param.name)) {
        const name = param.name.text;
        fnScope.declaredLocals.add(name);
        if (prepareWriteTxOrigins && (index === 0 || index === 1)) {
          fnScope.txCarriers.set(name, new Set(prepareWriteTxOrigins));
          return;
        }
        if (newTxCb && index === 0) {
          fnScope.txCarriers.set(name, new Set([name]));
          return;
        }
        if (isDirectDbTxType(paramTypeText)) {
          fnScope.txCarriers.set(name, new Set([name]));
          return;
        }
        if (name === 'session' && isDirectNonDbSessionType(paramTypeText)) {
          fnScope.excludedNonDbSessions.add(name);
          return;
        }
        if (STRICT_TX_IDENT_RE.test(name) || name === 'session') {
          fnScope.txCarriers.set(name, new Set([name]));
        }
        return;
      }

      if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const localName = el.name.text;
          fnScope.declaredLocals.add(localName);
          const propName =
            el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
          const propTypeText = findPropertyTypeText(param.type, propName, sf, ts);

          if (isDirectDbTxType(propTypeText)) {
            fnScope.txCarriers.set(localName, new Set([localName]));
            continue;
          }
          if (propName === 'session' && isDirectNonDbSessionType(propTypeText)) {
            fnScope.excludedNonDbSessions.add(localName);
            continue;
          }
          if (TX_PROP_KEY_RE.test(propName)) {
            fnScope.txCarriers.set(localName, new Set([localName]));
          }
        }
      }
    });
  };

  /**
   * 识别被 `await` 消费的挂起变量集合（`race`/`any` 或来自 `race`/`any` 的变量不会在 `await` 后解除 pending）。
   *
   * @param {import('typescript').AwaitExpression} awaitExpr
   * @param {Scope} scope
   * @returns {Set<string>}
   */
  const getAwaitedPendingVarNames = (awaitExpr, scope) => {
    /** @type {Set<string>} */
    const consumed = new Set();
    const inner = unwrapTransparentExpr(awaitExpr.expression, ts);
    if (ts.isIdentifier(inner) && scope.pendingTxOps.has(inner.text)) {
      consumed.add(inner.text);
      return consumed;
    }
    if (ts.isCallExpression(inner)) {
      const kind = getPromiseCombinatorKind(inner, ts);
      if (kind === 'all' || kind === 'allSettled') {
        const arg0 = inner.arguments[0] ? unwrapTransparentExpr(inner.arguments[0], ts) : null;
        if (arg0 && ts.isArrayLiteralExpression(arg0)) {
          for (const el of arg0.elements) {
            const unwrappedEl = unwrapTransparentExpr(el, ts);
            if (ts.isIdentifier(unwrappedEl) && scope.pendingTxOps.has(unwrappedEl.text)) {
              consumed.add(unwrappedEl.text);
            }
          }
        }
        return consumed;
      }
      if (!kind) {
        const rootName = getRootIdentifierName(inner.expression, ts);
        if (rootName && scope.pendingTxOps.has(rootName)) {
          consumed.add(rootName);
        }
      }
    }
    return consumed;
  };

  /**
   * @param {import('typescript').Node} root
   * @param {Scope} scope
   * @param {{ checkOverlap?: boolean }} [opts]
   */
  const scanExpression = (root, scope, opts = {}) => {
    /**
     * @param {import('typescript').Node} node
     * @param {Set<string> | null} awaitingPendingNames
     */
    const visit = (node, awaitingPendingNames) => {
      if (!node || ts.isTypeNode(node)) return;

      if (isFunctionLikeNode(node, ts)) {
        analyzeFunction(/** @type {import('typescript').FunctionLikeDeclaration} */ (node), scope);
        return;
      }

      if (ts.isAwaitExpression(node)) {
        const consumedNames = getAwaitedPendingVarNames(node, scope);
        visit(node.expression, consumedNames.size > 0 ? consumedNames : null);
        for (const name of consumedNames) {
          // `const p = Promise.race([...]); await p;` 即使返回，落败的事务分支仍可能在途，不可解除 pending
          if (!scope.nonSettlingPendingVars.has(name)) {
            scope.pendingTxOps.delete(name);
          }
        }
        // `await Promise.race([writeA({ session }), delay(100)])` / `Promise.any(...)` 返回后，
        // 仅对无法通过后续具名 `await op` 确认结束的匿名在途事务分支登记不可清除的挂起标记；
        // 若事务分支是已登记的具名 `op`（如 `await Promise.race([op, delay(10)])`），由 `op` 自身继续保持 pending，
        // 跳过 `await op` 时仍报错，显式 `await op` 后即可恢复串行写入。
        const inner = unwrapTransparentExpr(node.expression, ts);
        if (ts.isCallExpression(inner)) {
          const kind = getPromiseCombinatorKind(inner, ts);
          if (kind && NON_SETTLING_COMBINATOR_METHODS.has(kind)) {
            const arg0 = inner.arguments[0] ? unwrapTransparentExpr(inner.arguments[0], ts) : null;
            const hasMultipleBranches =
              !arg0 || !ts.isArrayLiteralExpression(arg0) || arg0.elements.length >= 2;
            if (hasMultipleBranches) {
              const untrackedInFlight = getUntrackedCombinatorInFlightOrigins(inner, scope, ts);
              if (untrackedInFlight.size > 0) {
                const key = `__non_settling_${inner.pos}`;
                scope.pendingTxOps.set(key, untrackedInFlight);
                scope.nonSettlingPendingVars.add(key);
              }
            }
          }
        }
        return;
      }

      if (ts.isCallExpression(node)) {
        const calleeName = getCalleeName(node.expression, ts);

        // 仅当 receiver 是直接局部变量标识符（如 `query.session(session)`）时才标记该局部查询对象
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'session'
        ) {
          const arg = node.arguments[0];
          const receiver = unwrapTransparentExpr(node.expression.expression, ts);
          if (arg && !isNullOrUndefinedExpr(arg, ts) && ts.isIdentifier(receiver)) {
            const argOrigins = collectTxOrigins(arg, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            const resolvedOrigins =
              argOrigins.size > 0
                ? argOrigins
                : new Set([ts.isIdentifier(arg) ? arg.text : ANONYMOUS_TX_ORIGIN]);
            markLocalQueryCarrier(scope, receiver.text, resolvedOrigins);
          }
        }

        // 1) Promise.all / allSettled / race / any（按分支共享 origin 精准判定内部并发）
        if (getPromiseCombinatorKind(node, ts)) {
          if (isPromiseCombinatorConcurrentOnSameTx(node, scope, ts)) {
            report(node, scope);
          }
        }

        // 2) batchRun / batchRunSettled（支持内联回调与命名闭包标识符 `batchRun(ids, update)`）
        if (
          calleeName &&
          BATCH_COMBINATOR_NAMES.has(calleeName) &&
          ts.isIdentifier(node.expression)
        ) {
          const origins = collectTxOrigins(node, scope, ts, {
            enterCallbacks: true,
            ignoreNewTxCallbacks: true,
            includeClosureRefs: true
          });
          if (origins.size > 0) {
            report(node, scope);
          }
        }

        // 3) arr.forEach(async (...) => ...tx...) 或 arr.forEach(txIoClosure)
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'forEach' &&
          node.arguments[0]
        ) {
          const cbArg = unwrapTransparentExpr(node.arguments[0], ts);
          const isInlineAsyncTx =
            isAsyncFunction(cbArg, ts) &&
            collectDirectFnTxIoOrigins(
              /** @type {import('typescript').FunctionLikeDeclaration} */ (cbArg),
              scope,
              ts
            ).size > 0;
          const isNamedTxClosure =
            ts.isIdentifier(cbArg) && Boolean(getTxIoClosureOrigins(scope, cbArg.text));
          if (isInlineAsyncTx || isNamedTxClosure) {
            report(node, scope);
          }
        }

        // 4) arr.map / flatMap 急切发起事务读写（内联回调与命名闭包复用同一直接执行体检查，放行 thunk 工厂）
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'map' || node.expression.name.text === 'flatMap') &&
          node.arguments[0]
        ) {
          const cbArg = unwrapTransparentExpr(node.arguments[0], ts);
          if (isFunctionLikeNode(cbArg, ts)) {
            const cb = /** @type {import('typescript').FunctionLikeDeclaration} */ (cbArg);
            if (!isNewTransactionCallback(cb, ts) && collectDirectFnTxIoOrigins(cb, scope, ts).size > 0) {
              report(node, scope);
            }
          } else if (ts.isIdentifier(cbArg) && getTxIoClosureOrigins(scope, cbArg.text)) {
            report(node, scope);
          }
        }

        // 5) arr.push(op({ session })) / arr.unshift(op({ session })) 收集急切事务 Promise
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'push' || node.expression.name.text === 'unshift')
        ) {
          for (const arg of node.arguments) {
            const unwrappedArg = unwrapTransparentExpr(arg, ts);
            if (ts.isCallExpression(unwrappedArg)) {
              const hasTx = getPromiseCombinatorKind(unwrappedArg, ts)
                ? getPromiseCombinatorInFlightOrigins(unwrappedArg, scope, ts).size > 0
                : getTxIoOperationOrigins(unwrappedArg, scope, ts).size > 0;
              if (hasTx) {
                report(node, scope);
                break;
              }
            }
          }
        }

        // 6) 若当前路径已有同一事务 origin 的挂起操作，再启动新的事务读写即构成重叠并发
        if (opts.checkOverlap && scope.pendingTxOps.size > 0) {
          const ioOrigins = getTxIoOperationOrigins(node, scope, ts);
          if (hasOverlappingPendingTxOp(scope, ioOrigins, awaitingPendingNames)) {
            report(node, scope);
          }
        }
      }

      ts.forEachChild(node, (child) => visit(child, awaitingPendingNames));
    };

    visit(root, null);
  };

  /**
   * 顺序分析语句列表，返回该块是否无条件终止（`return` / `throw`）。
   *
   * @param {import('typescript').NodeArray<import('typescript').Statement>} statements
   * @param {Scope} scope
   * @returns {{ terminated: boolean }}
   */
  const analyzeStatements = (statements, scope) => {
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        scope.declaredLocals.add(stmt.name.text);
        const ioOrigins = collectDirectFnTxIoOrigins(stmt, scope, ts);
        if (ioOrigins.size > 0) {
          scope.txIoClosures.set(stmt.name.text, ioOrigins);
        }
      }
    }

    let terminated = false;

    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            scope.declaredLocals.add(decl.name.text);
          } else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name)) scope.declaredLocals.add(el.name.text);
            }
          }
          if (!decl.initializer) continue;
          const init = decl.initializer;
          const declTypeText = decl.type ? decl.type.getText(sf) : null;
          const unwrapped = unwrapTransparentExpr(init, ts);

          if (ts.isIdentifier(decl.name) && isFunctionLikeNode(unwrapped, ts)) {
            const fn = /** @type {import('typescript').FunctionLikeDeclaration} */ (unwrapped);
            const ioOrigins = collectDirectFnTxIoOrigins(fn, scope, ts);
            if (ioOrigins.size > 0) {
              scope.txIoClosures.set(decl.name.text, ioOrigins);
            }
            analyzeFunction(fn, scope);
            continue;
          }

          scanExpression(init, scope, { checkOverlap: true });

          if (ts.isIdentifier(decl.name)) {
            const varName = decl.name.text;
            if (varName === 'session' && isDirectNonDbSessionType(declTypeText)) {
              scope.excludedNonDbSessions.add(varName);
              continue;
            }
            // 显式事务类型标注优先继承初始化表达式来源（如 `const alias: ClientSession = session` 保留 `'session'`），
            // 仅在初始化表达式无可追踪来源时才以自身变量名建立新来源。
            if (isDirectDbTxType(declTypeText)) {
              const inherited = collectTxOrigins(unwrapped, scope, ts, {
                enterCallbacks: false,
                skipAwaited: true
              });
              scope.txCarriers.set(varName, inherited.size > 0 ? inherited : new Set([varName]));
              continue;
            }
            if (ts.isAwaitExpression(unwrapped)) {
              const awaitedInner = unwrapTransparentExpr(unwrapped.expression, ts);
              if (
                ts.isCallExpression(awaitedInner) &&
                getCalleeName(awaitedInner.expression, ts) === 'startSession'
              ) {
                scope.txCarriers.set(varName, new Set([varName]));
              } else if (varName === 'session') {
                scope.excludedNonDbSessions.add(varName);
              }
              continue;
            }

            // 闭包别名 `const fn = update`
            if (ts.isIdentifier(unwrapped)) {
              const aliasedClosure = getTxIoClosureOrigins(scope, unwrapped.text);
              if (aliasedClosure) {
                scope.txIoClosures.set(varName, new Set(aliasedClosure));
                continue;
              }
            }

            // 未 await 的 Promise 组合器：
            // - `all`/`allSettled`：保留全部在途来源直至 `await varName`；
            // - `race`/`any`：仅对匿名未跟踪分支标记不可清除，已登记的具名 `op` 由 `op` 自身控制解除。
            if (ts.isCallExpression(unwrapped)) {
              const combinatorKind = getPromiseCombinatorKind(unwrapped, ts);
              if (combinatorKind) {
                const isNonSettling = NON_SETTLING_COMBINATOR_METHODS.has(combinatorKind);
                const inFlight = isNonSettling
                  ? getUntrackedCombinatorInFlightOrigins(unwrapped, scope, ts)
                  : getPromiseCombinatorInFlightOrigins(unwrapped, scope, ts);
                if (inFlight.size > 0) {
                  scope.pendingTxOps.set(varName, new Set(inFlight));
                  scope.txCarriers.set(varName, new Set(inFlight));
                  if (isNonSettling) {
                    scope.nonSettlingPendingVars.add(varName);
                  }
                }
                continue;
              }
            }

            // 可确认的惰性查询构造（尚无事务参数，或链尾 `.session(s)` 的 Mongoose Query）
            if (ts.isCallExpression(unwrapped) && isProvablyLazyQueryBuilderInit(unwrapped, scope, ts)) {
              scope.lazyQueryBuilders.add(varName);
              const origins = collectTxOrigins(unwrapped, scope, ts, {
                enterCallbacks: false,
                skipAwaited: true
              });
              if (origins.size > 0) {
                scope.txCarriers.set(varName, origins);
              }
              continue;
            }

            // 未 await 的事务 I/O 调用
            if (ts.isCallExpression(unwrapped)) {
              const ioOrigins = getTxIoOperationOrigins(unwrapped, scope, ts);
              if (ioOrigins.size > 0) {
                if (isUnexecutedQueryBuilderChain(unwrapped, LAZY_QUERY_BUILDER_CONSTRUCTORS, ts)) {
                  scope.lazyQueryBuilders.add(varName);
                }
                scope.pendingTxOps.set(varName, new Set(ioOrigins));
                scope.txCarriers.set(varName, new Set(ioOrigins));
                continue;
              }
            }

            // 同步构造的 tx 载体（`const opts = this.readOpts({ tx })`、`const executor = this.db(tx)`、`const writeTx = this.prepareWriteTx(tx)` 及句柄/run 别名）
            if (isWriteTxHandleExpr(unwrapped, scope, ts)) {
              scope.writeTxHandles.add(varName);
            } else if (isWriteTxRunFnExpr(unwrapped, scope, ts)) {
              scope.writeTxRunFns.add(varName);
            }
            const carrierOrigins = collectTxOrigins(unwrapped, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            if (carrierOrigins.size > 0) {
              scope.txCarriers.set(varName, carrierOrigins);
            }
          } else if (ts.isObjectBindingPattern(decl.name)) {
            const fromWriteTxHandle = isWriteTxHandleExpr(init, scope, ts);
            const initOrigins = collectTxOrigins(init, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            for (const el of decl.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              const localName = el.name.text;
              scope.declaredLocals.add(localName);
              const propName =
                el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
              if (fromWriteTxHandle && propName === 'run') {
                scope.writeTxRunFns.add(localName);
                if (initOrigins.size > 0) {
                  scope.txCarriers.set(localName, new Set(initOrigins));
                }
                continue;
              }
              if (fromWriteTxHandle && propName === 'executor') {
                if (initOrigins.size > 0) {
                  scope.txCarriers.set(localName, new Set(initOrigins));
                }
                continue;
              }
              if (
                TX_PROP_KEY_RE.test(propName) &&
                !isExcludedNonDbSession(scope, propName) &&
                initOrigins.size > 0
              ) {
                scope.txCarriers.set(localName, new Set(initOrigins));
              }
            }
          }
        }
        continue;
      }

      if (ts.isExpressionStatement(stmt)) {
        const expr = unwrapTransparentExpr(stmt.expression, ts);
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(expr.left)
        ) {
          const rhs = unwrapTransparentExpr(expr.right, ts);
          if (ts.isCallExpression(rhs)) {
            const combinatorKind = getPromiseCombinatorKind(rhs, ts);
            if (combinatorKind) {
              const isNonSettling = NON_SETTLING_COMBINATOR_METHODS.has(combinatorKind);
              const inFlight = isNonSettling
                ? getUntrackedCombinatorInFlightOrigins(rhs, scope, ts, expr.left.text)
                : getPromiseCombinatorInFlightOrigins(rhs, scope, ts);
              if (inFlight.size > 0) {
                scope.pendingTxOps.set(expr.left.text, new Set(inFlight));
                scope.txCarriers.set(expr.left.text, new Set(inFlight));
                if (isNonSettling) {
                  scope.nonSettlingPendingVars.add(expr.left.text);
                }
              }
              continue;
            }
            if (!isProvablyLazyQueryBuilderInit(rhs, scope, ts)) {
              const ioOrigins = getTxIoOperationOrigins(rhs, scope, ts);
              if (ioOrigins.size > 0) {
                scope.pendingTxOps.set(expr.left.text, new Set(ioOrigins));
                scope.txCarriers.set(expr.left.text, new Set(ioOrigins));
              }
            }
          } else {
            const rhsOrigins = collectTxOrigins(rhs, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            if (rhsOrigins.size > 0) {
              scope.txCarriers.set(expr.left.text, rhsOrigins);
            }
          }
          continue;
        }
        // 裸执行未 `await` 的急切事务读写或含事务在途操作的 Promise 组合器
        if (ts.isCallExpression(expr)) {
          const combinatorKind = getPromiseCombinatorKind(expr, ts);
          if (combinatorKind) {
            if (getPromiseCombinatorInFlightOrigins(expr, scope, ts).size > 0) {
              report(expr, scope);
            }
          } else if (
            !isProvablyLazyQueryBuilderInit(expr, scope, ts) &&
            getTxIoOperationOrigins(expr, scope, ts).size > 0
          ) {
            report(expr, scope);
          }
        }
        continue;
      }

      if (ts.isReturnStatement(stmt)) {
        if (stmt.expression) {
          const ret = unwrapTransparentExpr(stmt.expression, ts);
          if (ts.isIdentifier(ret) && scope.pendingTxOps.has(ret.text)) {
            scope.pendingTxOps.delete(ret.text);
          }
          scanExpression(stmt.expression, scope, { checkOverlap: true });
        }
        terminated = true;
        continue;
      }

      if (ts.isThrowStatement(stmt)) {
        if (stmt.expression) scanExpression(stmt.expression, scope, { checkOverlap: true });
        terminated = true;
        continue;
      }

      if (ts.isBlock(stmt)) {
        const blockScope = createScope(scope);
        const res = analyzeStatements(stmt.statements, blockScope);
        scope.pendingTxOps = blockScope.pendingTxOps;
        scope.nonSettlingPendingVars = blockScope.nonSettlingPendingVars;
        if (res.terminated) terminated = true;
        continue;
      }

      if (ts.isIfStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const beforeNonSettling = new Set(scope.nonSettlingPendingVars);
        const thenRes = analyzeBranch(stmt.thenStatement, scope, beforePending, beforeNonSettling);
        if (stmt.elseStatement) {
          const elseRes = analyzeBranch(stmt.elseStatement, scope, beforePending, beforeNonSettling);
          if (thenRes.terminated && elseRes.terminated) {
            scope.pendingTxOps = new Map();
            scope.nonSettlingPendingVars = new Set();
            terminated = true;
          } else if (thenRes.terminated) {
            scope.pendingTxOps = elseRes.pending;
            scope.nonSettlingPendingVars = elseRes.nonSettling;
          } else if (elseRes.terminated) {
            scope.pendingTxOps = thenRes.pending;
            scope.nonSettlingPendingVars = thenRes.nonSettling;
          } else {
            scope.pendingTxOps = unionPendingMaps(thenRes.pending, elseRes.pending);
            scope.nonSettlingPendingVars = new Set([...thenRes.nonSettling, ...elseRes.nonSettling]);
          }
        } else {
          scope.pendingTxOps = thenRes.terminated
            ? beforePending
            : unionPendingMaps(beforePending, thenRes.pending);
          scope.nonSettlingPendingVars = thenRes.terminated
            ? beforeNonSettling
            : new Set([...beforeNonSettling, ...thenRes.nonSettling]);
        }
        continue;
      }

      if (
        ts.isForStatement(stmt) ||
        ts.isForOfStatement(stmt) ||
        ts.isForInStatement(stmt) ||
        ts.isWhileStatement(stmt) ||
        ts.isDoStatement(stmt)
      ) {
        if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
          scanExpression(stmt.expression, scope, { checkOverlap: true });
        } else if (ts.isForStatement(stmt)) {
          if (stmt.initializer) scanExpression(stmt.initializer, scope, { checkOverlap: true });
          if (stmt.condition) scanExpression(stmt.condition, scope, { checkOverlap: true });
          if (stmt.incrementor) scanExpression(stmt.incrementor, scope, { checkOverlap: true });
        } else {
          scanExpression(stmt.expression, scope, { checkOverlap: true });
        }
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const beforeNonSettling = new Set(scope.nonSettlingPendingVars);
        const bodyRes = analyzeBranch(stmt.statement, scope, beforePending, beforeNonSettling);
        if (!bodyRes.terminated) {
          for (const [k] of bodyRes.pending) {
            if (!beforePending.has(k)) {
              report(stmt.statement, scope);
              break;
            }
          }
          scope.pendingTxOps = unionPendingMaps(beforePending, bodyRes.pending);
          scope.nonSettlingPendingVars = new Set([...beforeNonSettling, ...bodyRes.nonSettling]);
        }
        continue;
      }

      if (ts.isTryStatement(stmt)) {
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const beforeNonSettling = new Set(scope.nonSettlingPendingVars);
        const tryScope = createScope(scope, {
          pendingTxOps: beforePending,
          nonSettlingPendingVars: beforeNonSettling
        });
        const tryRes = analyzeStatements(stmt.tryBlock.statements, tryScope);
        let mergedPending = tryRes.terminated ? new Map() : tryScope.pendingTxOps;
        let mergedNonSettling = tryRes.terminated
          ? new Set()
          : new Set(tryScope.nonSettlingPendingVars);
        let allTerminated = tryRes.terminated;

        if (stmt.catchClause) {
          const catchEntryPending = unionPendingMaps(beforePending, tryScope.pendingTxOps);
          const catchEntryNonSettling = new Set([
            ...beforeNonSettling,
            ...tryScope.nonSettlingPendingVars
          ]);
          const catchScope = createScope(scope, {
            pendingTxOps: catchEntryPending,
            nonSettlingPendingVars: catchEntryNonSettling
          });
          const catchRes = analyzeStatements(stmt.catchClause.block.statements, catchScope);
          if (!catchRes.terminated) {
            mergedPending = unionPendingMaps(mergedPending, catchScope.pendingTxOps);
            addAll(mergedNonSettling, catchScope.nonSettlingPendingVars);
            allTerminated = false;
          }
        } else {
          allTerminated = false;
        }

        if (stmt.finallyBlock) {
          const finallyEntry = unionPendingMaps(
            mergedPending,
            unionPendingMaps(beforePending, tryScope.pendingTxOps)
          );
          const finallyNonSettling = new Set([
            ...mergedNonSettling,
            ...beforeNonSettling,
            ...tryScope.nonSettlingPendingVars
          ]);
          const finallyScope = createScope(scope, {
            pendingTxOps: finallyEntry,
            nonSettlingPendingVars: finallyNonSettling
          });
          const finallyRes = analyzeStatements(stmt.finallyBlock.statements, finallyScope);
          scope.pendingTxOps = finallyScope.pendingTxOps;
          scope.nonSettlingPendingVars = finallyScope.nonSettlingPendingVars;
          if (finallyRes.terminated) terminated = true;
        } else {
          scope.pendingTxOps = mergedPending;
          scope.nonSettlingPendingVars = mergedNonSettling;
          if (allTerminated) terminated = true;
        }
        continue;
      }

      if (ts.isSwitchStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const beforeNonSettling = new Set(scope.nonSettlingPendingVars);
        let hasDefault = false;
        /** @type {Map<string, Set<string>>} */
        let outPending = new Map();
        /** @type {Set<string>} */
        const outNonSettling = new Set();
        for (const clause of stmt.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) hasDefault = true;
          const clauseScope = createScope(scope, {
            pendingTxOps: beforePending,
            nonSettlingPendingVars: beforeNonSettling
          });
          const clauseRes = analyzeStatements(clause.statements, clauseScope);
          if (!clauseRes.terminated) {
            outPending = unionPendingMaps(outPending, clauseScope.pendingTxOps);
            addAll(outNonSettling, clauseScope.nonSettlingPendingVars);
          }
        }
        scope.pendingTxOps = hasDefault ? outPending : unionPendingMaps(beforePending, outPending);
        scope.nonSettlingPendingVars = hasDefault
          ? outNonSettling
          : new Set([...beforeNonSettling, ...outNonSettling]);
        continue;
      }

      if (ts.isFunctionDeclaration(stmt)) {
        analyzeFunction(stmt, scope);
        continue;
      }

      scanExpression(stmt, scope, { checkOverlap: true });
    }

    return { terminated };
  };

  /**
   * @param {import('typescript').Statement} stmt
   * @param {Scope} parentScope
   * @param {Map<string, Set<string>>} entryPending
   * @param {Set<string>} entryNonSettling
   * @returns {{ pending: Map<string, Set<string>>; nonSettling: Set<string>; terminated: boolean }}
   */
  const analyzeBranch = (stmt, parentScope, entryPending, entryNonSettling) => {
    const branchScope = createScope(parentScope, {
      pendingTxOps: entryPending,
      nonSettlingPendingVars: entryNonSettling
    });
    const res = ts.isBlock(stmt)
      ? analyzeStatements(stmt.statements, branchScope)
      : analyzeStatements(ts.factory.createNodeArray([stmt]), branchScope);
    return {
      pending: branchScope.pendingTxOps,
      nonSettling: branchScope.nonSettlingPendingVars,
      terminated: res.terminated
    };
  };

  /**
   * @param {import('typescript').FunctionLikeDeclaration} fn
   * @param {Scope} parentScope
   */
  const analyzeFunction = (fn, parentScope) => {
    if (!fn.body) return;
    const fnScope = createScope(parentScope, { isFunctionBoundary: true });
    seedFunctionParams(fn, fnScope);
    if (ts.isBlock(fn.body)) {
      analyzeStatements(fn.body.statements, fnScope);
    } else {
      scanExpression(fn.body, fnScope, { checkOverlap: false });
    }
  };

  const rootScope = createScope(null, { isFunctionBoundary: true });
  analyzeStatements(sf.statements, rootScope);
  return violations;
};

/**
 * 供根目录 `eslint.config.mjs` 注册的自定义规则 `fastgpt/no-parallel-tx-session`。
 *
 * @param {import('typescript')} ts
 * @returns {import('eslint').Rule.RuleModule}
 */
export const createNoParallelTxSessionRule = (ts) => ({
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow concurrent reads or writes on the same database transaction session'
    },
    schema: []
  },
  create: (context) => ({
    Program: () => {
      const content = context.sourceCode?.text ?? context.getSourceCode().text;
      const violations = findParallelTxSessionViolations({
        filePath: context.filename,
        content,
        ts
      });
      for (const violation of violations) {
        context.report({
          loc: violation.loc,
          message: violation.message
        });
      }
    }
  })
});
