// @ts-check

/**
 * 静态拦截同一数据库事务会话（MongoDB `ClientSession` / DAL `DbSession` / Kysely `Transaction`）
 * 内的并发读写操作，基于「事务会话来源（origin）+ 函数内控制流挂起集合」模型：
 * 1. 并发组合器：
 *    - `Promise.all` / `allSettled` / `race` / `any`：对数组字面量逐分支解析事务 origin，仅当同一事务
 *      origin 在两个及以上分支并发（或展开/动态数组携带事务操作）时报错，放行「单笔事务 + 外部非事务请求」
 *      及不同独立事务会话并发；
 *    - `batchRun` / `batchRunSettled`、`arr.forEach(...)`：同时支持内联回调与命名闭包标识符（如 `batchRun(ids, update)`）；
 * 2. 集合构建器：`.map` / `.flatMap`（内联或命名闭包）与 `.push` / `.unshift` 急切收集事务 Promise；
 * 3. 控制流可达的先发后等重叠并发与未 `await` 裸调用：
 *    - 在 `if` / `else` / `try` / `catch` / `finally` / `switch` / 循环间按可达路径传播挂起中的事务 Promise；
 *    - 仅对可确认为 Mongoose 惰性 `Query` 的构造/延迟 `.session()` 绑定免于立即登记为挂起操作，原生 `Collection.findOne(..., { session })`
 *      等直接携带事务参数的调用均按已启动操作登记。
 */

export const NO_PARALLEL_TX_SESSION_MESSAGE =
  '禁止在同一数据库事务会话内并发执行读写操作（MongoDB ClientSession 与 OceanBase 单连接事务均禁止并发）。必在事务内请改为顺序 await；事务参数可选时，DAL 仓储用 this.runReadPair / runTransactionalReadPair，存量 ClientSession 用 runMongoSessionTasks（传入惰性 thunk）。';

const FAST_PATH_RE =
  /(session|tx|db|readDb|readOpts|txOpts|mongoSessionRun|runInTransaction|withTransaction|ClientSession|DbSession|KyselyTransaction)/;

const STRICT_TX_IDENT_RE = /^(tx|clientSession|mongoSession|txOpts)$/;
const TX_PROP_KEY_RE = /^(session|tx|clientSession|mongoSession)$/;
const DB_TX_TYPE_RE = /\b(ClientSession|DbSession|KyselyTransaction)\b|\bTransaction\s*</;
const NON_DB_SESSION_TYPE_RE =
  /\b(Sandbox|Auth|Chat|Login|User|OAuth|Stripe|AgentSandbox|SessionData|SessionInfo|SessionRecord|SessionState|SessionConfig)\w*\b/i;

const PROMISE_COMBINATOR_METHODS = new Set(['all', 'allSettled', 'race', 'any']);
const BATCH_COMBINATOR_NAMES = new Set(['batchRun', 'batchRunSettled']);
const TX_WRAPPER_NAMES = new Set(['mongoSessionRun', 'runInTransaction', 'withTransaction']);
const DAL_TX_FACTORY_METHODS = new Set(['txOpts', 'readOpts', 'db', 'readDb']);
const SESSION_BRIDGE_HELPERS = new Set([
  'bridgeClientSessionToDbSession',
  'bridgeDbSessionToClientSession',
  'unwrapNativeDbSession',
  'unwrapMongoSession',
  'toMongoSessionOptions',
  'startSession'
]);
const LAZY_QUERY_BUILDER_CONSTRUCTORS = new Set([
  'find',
  'findOne',
  'findById',
  'exists',
  'aggregate',
  'distinct',
  'countDocuments',
  'selectFrom'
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
 *   txClosures: Map<string, Set<string>>;
 *   lazyQueryBuilders: Set<string>;
 *   excludedNonDbSessions: Set<string>;
 *   pendingTxOps: Map<string, Set<string>>;
 *   reportedNodes: Set<import('typescript').Node>;
 * }} Scope
 */

/**
 * @param {Scope | null} parent
 * @param {{ isFunctionBoundary?: boolean; pendingTxOps?: Map<string, Set<string>> }} [opts]
 * @returns {Scope}
 */
const createScope = (parent, opts = {}) => ({
  parent,
  isFunctionBoundary: Boolean(opts.isFunctionBoundary),
  declaredLocals: new Set(),
  txCarriers: new Map(),
  txClosures: new Map(),
  lazyQueryBuilders: new Set(),
  excludedNonDbSessions: new Set(),
  pendingTxOps: opts.pendingTxOps
    ? clonePendingMap(opts.pendingTxOps)
    : opts.isFunctionBoundary || !parent
      ? new Map()
      : clonePendingMap(parent.pendingTxOps),
  reportedNodes: parent ? parent.reportedNodes : new Set()
});

/**
 * @param {Scope} scope
 * @param {string} name
 */
const isExcludedNonDbSession = (scope, name) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.excludedNonDbSessions.has(name)) return true;
    if (cur.txCarriers.has(name) || cur.txClosures.has(name)) return false;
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
const getTxClosureOrigins = (scope, name, shadowedNames) => {
  if (shadowedNames?.has(name)) return null;
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    const origins = cur.txClosures.get(name);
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
 * 例如 `session` -> `{'session'}`、`const tx = bridge(session)` -> `{'session'}`、
 * `const opts = this.readOpts({ tx })` -> `{'tx'}`、`const find = async () => ...session...` -> `{'session'}`。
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

      // 调用捕获了外层事务会话的局部闭包（如 `find(skillId)`）
      if (ts.isIdentifier(node.expression)) {
        const closureOrigins = getTxClosureOrigins(scope, node.expression.text, shadowed);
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
          // 仍需遍历 receiver 的其他链式调用（如有）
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
          if ((methodName === 'txOpts' || methodName === 'db') && !isNullOrUndefinedExpr(arg, ts)) {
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
        const closureOrigins = getTxClosureOrigins(scope, name, shadowed);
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
 * 判断调用链是否为可确认的 Mongoose/Kysely 惰性查询构建器构造（不立即发送 I/O）：
 * - 构造阶段尚未携带事务会话（如 `const q = MongoUser.findOne(filter)`，后续通过 `q.session(session)` 延迟绑定）；
 * - 或链尾显式调用 `.session(s)`（原生 MongoDB `Collection.findOne` 返回 Promise，无 `.session()` 方法；
 *   因此 `.session()` 链式构造必为 Mongoose 惰性 `Query`/`Aggregate`，且未以 `.exec()`/`.lean()` 启动）。
 *
 * 原生 `col.findOne(filter, { session })` / `col.countDocuments(..., { session })` 不满足此条件，
 * 会按已启动的事务操作登记到 `pendingTxOps`。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 */
const isProvablyLazyQueryBuilderInit = (call, scope, ts) => {
  const calleeName = getCalleeName(call.expression, ts);
  // 链尾 `.session(s)` 属于 Mongoose Query 延迟绑定（非 `.exec()`）
  if (ts.isPropertyAccessExpression(call.expression) && calleeName === 'session') {
    return true;
  }
  // 尚未绑定事务会话的构造器调用（如 `const q = MongoUser.findOne(...)`）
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
 * 判断调用是否为对已声明的惰性查询构建器变量做配置 mutator（如 `query.limit(10)` / `query.read('primary')`）。
 *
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
 * 判断调用链是否包含构造器起头（用于识别 `const query = this.model.find(..., readOpts).sort(...)`
 * 以便放行其自身的 `query.limit(...)` / `query.read(...)` 配置语句，同时仍将其登记到 `pendingTxOps`
 * 拦截任何与其他事务操作的重叠）。
 *
 * @param {import('typescript').CallExpression} call
 * @param {import('typescript')} ts
 */
const startsFromQueryConstructor = (call, ts) => {
  /** @type {import('typescript').Node} */
  let cur = call;
  while (ts.isCallExpression(cur)) {
    const name = getCalleeName(cur.expression, ts);
    if (name && LAZY_QUERY_BUILDER_CONSTRUCTORS.has(name)) return true;
    if (ts.isPropertyAccessExpression(cur.expression)) {
      cur = unwrapTransparentExpr(cur.expression.expression, ts);
    } else {
      break;
    }
  }
  return false;
};

/**
 * 获取事务 I/O 调用的事务来源集合；若非事务 I/O 调用则返回空集合。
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

  if (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'Promise' &&
    PROMISE_COMBINATOR_METHODS.has(call.expression.name.text)
  ) {
    return new Set();
  }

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
 * 收集函数体内捕获的外层事务会话来源集合（仅当函数自身未显式声明同名 session/tx 参数）。
 *
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {Scope} outerScope
 * @param {import('typescript')} ts
 * @returns {Set<string>}
 */
const collectClosureOuterTxOrigins = (fn, outerScope, ts) => {
  /** @type {Set<string>} */
  const captured = new Set();
  if (!fn.body) return captured;
  const paramNames = collectParamNames(fn, ts);
  for (const p of paramNames) {
    if (TX_PROP_KEY_RE.test(p)) return captured;
  }

  /**
   * @param {import('typescript').Node} node
   * @param {Set<string>} shadowed
   */
  const walk = (node, shadowed) => {
    if (!node || ts.isTypeNode(node)) return;
    if (isFunctionLikeNode(node, ts) && node !== fn) {
      const inner = /** @type {import('typescript').FunctionLikeDeclaration} */ (node);
      const nextShadowed = new Set(shadowed);
      for (const p of collectParamNames(inner, ts)) nextShadowed.add(p);
      if (inner.body) walk(inner.body, nextShadowed);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'session'
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isIdentifier(arg)) {
        const origins = getTxCarrierOrigins(outerScope, arg.text, shadowed);
        if (origins) addAll(captured, origins);
      }
    }
    if (ts.isIdentifier(node) && isStandaloneOrSessionValueUse(node, ts)) {
      const carrierOrigins = getTxCarrierOrigins(outerScope, node.text, shadowed);
      if (carrierOrigins) addAll(captured, carrierOrigins);
      const closureOrigins = getTxClosureOrigins(outerScope, node.text, shadowed);
      if (closureOrigins) addAll(captured, closureOrigins);
    }
    ts.forEachChild(node, (child) => walk(child, shadowed));
  };
  walk(fn.body, paramNames);
  return captured;
};

/**
 * 检查 `Promise.all` / `allSettled` / `race` / `any` 是否在同一事务会话上并发了多个分支。
 * - 数组字面量 `[e1, e2, ...]`：逐分支收集 tx origins；仅当存在同一 origin 跨越 >= 2 个分支，
 *   或存在携带 tx origin 的展开元素 `...tasks` 时判为违规（放行 `[write({ session }), fetchExternal()]`
 *   及 `[write({ session: s1 }), write({ session: s2 })]`）。
 * - 非数组字面量（如 `Promise.all(tasks)`、`Promise.all(ids.map(...))`）：只要携带任意 tx origin 即违规。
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
      const branchOrigins = collectTxOrigins(element, scope, ts, {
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
    fn.parameters.forEach((param, index) => {
      const paramTypeText = param.type ? param.type.getText(sf) : null;

      if (ts.isIdentifier(param.name)) {
        const name = param.name.text;
        fnScope.declaredLocals.add(name);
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
   * @param {import('typescript').FunctionLikeDeclaration} cb
   * @param {Scope} outerScope
   */
  const callbackStartsTxIoOperation = (cb, outerScope) => {
    if (!cb.body) return false;
    const cbScope = createScope(outerScope, { isFunctionBoundary: true });
    for (const p of collectParamNames(cb, ts)) {
      if (!STRICT_TX_IDENT_RE.test(p)) cbScope.excludedNonDbSessions.add(p);
    }
    let hit = false;
    /** @param {import('typescript').Node} n */
    const walk = (n) => {
      if (hit || !n || ts.isTypeNode(n)) return;
      if (isFunctionLikeNode(n, ts) && n !== cb) return;
      if (ts.isCallExpression(n) && getTxIoOperationOrigins(n, cbScope, ts).size > 0) {
        hit = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(cb.body);
    return hit;
  };

  /**
   * 识别被 `await` 消费的挂起变量集合：
   * - `await p`、`await query.lean()` / `await query.exec()`；
   * - `await Promise.all([p, fetchMeta()])` / `await Promise.allSettled([p, fetchMeta()])`（`race`/`any`
   *   在返回时其他分支可能仍在后台运行，因此不解除 pending）。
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
      if (
        ts.isPropertyAccessExpression(inner.expression) &&
        ts.isIdentifier(inner.expression.expression) &&
        inner.expression.expression.text === 'Promise' &&
        (inner.expression.name.text === 'all' || inner.expression.name.text === 'allSettled')
      ) {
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
      const rootName = getRootIdentifierName(inner.expression, ts);
      if (rootName && scope.pendingTxOps.has(rootName)) {
        consumed.add(rootName);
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
          scope.pendingTxOps.delete(name);
        }
        return;
      }

      if (ts.isCallExpression(node)) {
        const calleeName = getCalleeName(node.expression, ts);

        // 仅当 receiver 是直接局部变量标识符（如 `query.session(session)`）时才标记该局部查询对象，
        // 避免链式 `Model.findOne().session(session)` 误把 `Model` 本身染毒。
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

        // 1) Promise.all / allSettled / race / any（按分支共享 origin 精准判定）
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'Promise' &&
          PROMISE_COMBINATOR_METHODS.has(node.expression.name.text)
        ) {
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

        // 3) arr.forEach(async (...) => ...tx...) 或 arr.forEach(txClosure)
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'forEach' &&
          node.arguments[0]
        ) {
          const cbArg = unwrapTransparentExpr(node.arguments[0], ts);
          const isInlineAsyncTx =
            isAsyncFunction(cbArg, ts) &&
            collectTxOrigins(cbArg, scope, ts, {
              enterCallbacks: true,
              ignoreNewTxCallbacks: true,
              includeClosureRefs: true
            }).size > 0;
          const isNamedTxClosure =
            ts.isIdentifier(cbArg) && Boolean(getTxClosureOrigins(scope, cbArg.text));
          if (isInlineAsyncTx || isNamedTxClosure) {
            report(node, scope);
          }
        }

        // 4) arr.map / flatMap 急切发起事务读写（支持内联回调与命名闭包 `ids.map(update)`）
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'map' || node.expression.name.text === 'flatMap') &&
          node.arguments[0]
        ) {
          const cbArg = unwrapTransparentExpr(node.arguments[0], ts);
          if (isFunctionLikeNode(cbArg, ts)) {
            const cb = /** @type {import('typescript').FunctionLikeDeclaration} */ (cbArg);
            if (!isNewTransactionCallback(cb, ts) && callbackStartsTxIoOperation(cb, scope)) {
              report(node, scope);
            }
          } else if (ts.isIdentifier(cbArg) && getTxClosureOrigins(scope, cbArg.text)) {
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
            if (
              ts.isCallExpression(unwrappedArg) &&
              getTxIoOperationOrigins(unwrappedArg, scope, ts).size > 0
            ) {
              report(node, scope);
              break;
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
        const captured = collectClosureOuterTxOrigins(stmt, scope, ts);
        if (captured.size > 0) {
          scope.txClosures.set(stmt.name.text, captured);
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
            const captured = collectClosureOuterTxOrigins(fn, scope, ts);
            if (captured.size > 0) {
              scope.txClosures.set(decl.name.text, captured);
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
            if (isDirectDbTxType(declTypeText)) {
              scope.txCarriers.set(varName, new Set([varName]));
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
              const aliasedClosure = getTxClosureOrigins(scope, unwrapped.text);
              if (aliasedClosure) {
                scope.txClosures.set(varName, new Set(aliasedClosure));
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

            // 未 await 的事务 I/O 调用（包含原生 `col.findOne(filter, { session })` 与 `this.model.find(..., readOpts)`）
            if (ts.isCallExpression(unwrapped)) {
              const ioOrigins = getTxIoOperationOrigins(unwrapped, scope, ts);
              if (ioOrigins.size > 0) {
                if (startsFromQueryConstructor(unwrapped, ts)) {
                  scope.lazyQueryBuilders.add(varName);
                }
                scope.pendingTxOps.set(varName, new Set(ioOrigins));
                scope.txCarriers.set(varName, new Set(ioOrigins));
                continue;
              }
            }

            // 同步构造的 tx 载体（`const opts = this.readOpts({ tx })`、`const executor = this.db(tx)`、
            // `const ctx = { teamId, session }`、`const tx = bridge...(session)`）
            const carrierOrigins = collectTxOrigins(unwrapped, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            if (carrierOrigins.size > 0) {
              scope.txCarriers.set(varName, carrierOrigins);
            }
          } else if (ts.isObjectBindingPattern(decl.name)) {
            const initOrigins = collectTxOrigins(init, scope, ts, {
              enterCallbacks: false,
              skipAwaited: true
            });
            for (const el of decl.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              const localName = el.name.text;
              const propName =
                el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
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
        // 支持 `let p; p = writeA({ session });` 赋值语句登记 pendingTxOps
        if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(expr.left)
        ) {
          const rhs = unwrapTransparentExpr(expr.right, ts);
          if (ts.isCallExpression(rhs) && !isProvablyLazyQueryBuilderInit(rhs, scope, ts)) {
            const ioOrigins = getTxIoOperationOrigins(rhs, scope, ts);
            if (ioOrigins.size > 0) {
              scope.pendingTxOps.set(expr.left.text, new Set(ioOrigins));
              scope.txCarriers.set(expr.left.text, new Set(ioOrigins));
            }
          }
          continue;
        }
        // 裸执行未 `await` 的急切事务读写调用
        if (
          ts.isCallExpression(expr) &&
          !isProvablyLazyQueryBuilderInit(expr, scope, ts) &&
          getTxIoOperationOrigins(expr, scope, ts).size > 0
        ) {
          report(expr, scope);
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
        if (res.terminated) terminated = true;
        continue;
      }

      if (ts.isIfStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const thenRes = analyzeBranch(stmt.thenStatement, scope, beforePending);
        if (stmt.elseStatement) {
          const elseRes = analyzeBranch(stmt.elseStatement, scope, beforePending);
          if (thenRes.terminated && elseRes.terminated) {
            scope.pendingTxOps = new Map();
            terminated = true;
          } else if (thenRes.terminated) {
            scope.pendingTxOps = elseRes.pending;
          } else if (elseRes.terminated) {
            scope.pendingTxOps = thenRes.pending;
          } else {
            scope.pendingTxOps = unionPendingMaps(thenRes.pending, elseRes.pending);
          }
        } else {
          // 无 else 时，跳过 if 的路径仍保留 beforePending
          scope.pendingTxOps = thenRes.terminated
            ? beforePending
            : unionPendingMaps(beforePending, thenRes.pending);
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
        const bodyRes = analyzeBranch(stmt.statement, scope, beforePending);
        // 若循环体末尾仍留有循环内新启动的未 await 事务操作，下一轮迭代将与其重叠并发
        if (!bodyRes.terminated) {
          for (const [k] of bodyRes.pending) {
            if (!beforePending.has(k)) {
              report(stmt.statement, scope);
              break;
            }
          }
          scope.pendingTxOps = unionPendingMaps(beforePending, bodyRes.pending);
        }
        continue;
      }

      if (ts.isTryStatement(stmt)) {
        const beforePending = clonePendingMap(scope.pendingTxOps);
        const tryScope = createScope(scope, { pendingTxOps: beforePending });
        const tryRes = analyzeStatements(stmt.tryBlock.statements, tryScope);
        let mergedPending = tryRes.terminated ? new Map() : tryScope.pendingTxOps;
        let allTerminated = tryRes.terminated;

        if (stmt.catchClause) {
          // try 块可能在任意点抛出，因此 catch 入口保守继承 beforePending ∪ try 末尾挂起项
          const catchEntryPending = unionPendingMaps(beforePending, tryScope.pendingTxOps);
          const catchScope = createScope(scope, { pendingTxOps: catchEntryPending });
          const catchRes = analyzeStatements(stmt.catchClause.block.statements, catchScope);
          if (!catchRes.terminated) {
            mergedPending = unionPendingMaps(mergedPending, catchScope.pendingTxOps);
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
          const finallyScope = createScope(scope, { pendingTxOps: finallyEntry });
          const finallyRes = analyzeStatements(stmt.finallyBlock.statements, finallyScope);
          scope.pendingTxOps = finallyScope.pendingTxOps;
          if (finallyRes.terminated) terminated = true;
        } else {
          scope.pendingTxOps = mergedPending;
          if (allTerminated) terminated = true;
        }
        continue;
      }

      if (ts.isSwitchStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        const beforePending = clonePendingMap(scope.pendingTxOps);
        let hasDefault = false;
        /** @type {Map<string, Set<string>>} */
        let outPending = new Map();
        for (const clause of stmt.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) hasDefault = true;
          const clauseScope = createScope(scope, { pendingTxOps: beforePending });
          const clauseRes = analyzeStatements(clause.statements, clauseScope);
          if (!clauseRes.terminated) {
            outPending = unionPendingMaps(outPending, clauseScope.pendingTxOps);
          }
        }
        scope.pendingTxOps = hasDefault ? outPending : unionPendingMaps(beforePending, outPending);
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
   * @returns {{ pending: Map<string, Set<string>>; terminated: boolean }}
   */
  const analyzeBranch = (stmt, parentScope, entryPending) => {
    const branchScope = createScope(parentScope, { pendingTxOps: entryPending });
    const res = ts.isBlock(stmt)
      ? analyzeStatements(stmt.statements, branchScope)
      : analyzeStatements(ts.factory.createNodeArray([stmt]), branchScope);
    return { pending: branchScope.pendingTxOps, terminated: res.terminated };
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
