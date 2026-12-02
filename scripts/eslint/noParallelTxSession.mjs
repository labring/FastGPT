// @ts-check

/**
 * 静态拦截同一数据库事务会话（MongoDB `ClientSession` / DAL `DbSession` / Kysely `Transaction`）
 * 内的并发读写操作，覆盖：
 * 1. 并发组合器：`Promise.all` / `allSettled` / `race` / `any`、`batchRun` / `batchRunSettled`、
 *    `Array.prototype.forEach(async ...)`（支持局部别名/包装对象 `opts`/`ctx`/`readOpts`/`txOpts`/`executor`、
 *    `query.session(session)` 延迟绑定、局部闭包函数 `const find = async () => ...session...`，
 *    以及 `mongoSessionRun`/`runInTransaction`/`withTransaction`/`transaction().execute` 任意命名的回调参数）；
 * 2. 集合构建器：在 `.map` / `.flatMap` / `.push` / `.unshift` 中急切发起事务读写；
 * 3. 先发后等重叠并发与未 `await` 裸调用：同一作用域内前一个事务操作尚未 `await` 时启动下一个事务操作，
 *    或裸执行未 `await` 的事务读写语句。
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

/**
 * 判断类型文本是否为直接的事务会话类型（排除接收 `tx`/`session` 的回调函数签名 `(...) => ...`）。
 *
 * @param {string | null} typeText
 */
const isDirectDbTxType = (typeText) =>
  Boolean(typeText && !typeText.includes('=>') && DB_TX_TYPE_RE.test(typeText));

/**
 * 判断类型文本是否为非 DB 的业务会话类型（排除回调函数签名）。
 *
 * @param {string | null} typeText
 */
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
 * 获取链式调用/属性访问最左侧的根标识符（如 `query.session(s)` -> `query`）。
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
 * 判断函数是否是事务包装器的直接回调（其第 1 参数恒为新事务会话）。
 * 支持 `mongoSessionRun(cb)`、`*.runInTransaction(cb)`、`*.withTransaction(cb)` 及 Kysely `*.transaction().execute(cb)`。
 *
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
    // `session.sourceType` / `session.inTransaction()`：对名为 `session` 的对象做字段/方法访问不视为传递 DB 会话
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
 * @typedef {{
 *   parent: Scope | null;
 *   txCarriers: Set<string>;
 *   txClosures: Set<string>;
 *   lazyQueryBuilders: Set<string>;
 *   excludedNonDbSessions: Set<string>;
 *   pendingTxOps: Map<string, import('typescript').Node>;
 *   reportedNodes: Set<import('typescript').Node>;
 * }} Scope
 */

/**
 * @param {Scope | null} parent
 * @returns {Scope}
 */
const createScope = (parent) => ({
  parent,
  txCarriers: new Set(),
  txClosures: new Set(),
  lazyQueryBuilders: new Set(),
  excludedNonDbSessions: new Set(),
  pendingTxOps: new Map(),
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
 */
const isTxCarrier = (scope, name, shadowedNames) => {
  if (shadowedNames?.has(name)) return false;
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.txCarriers.has(name) || cur.pendingTxOps.has(name)) return true;
    if (cur.excludedNonDbSessions.has(name)) return false;
    cur = cur.parent;
  }
  return false;
};

/**
 * @param {Scope} scope
 * @param {string} name
 * @param {Set<string>} [shadowedNames]
 */
const isTxClosure = (scope, name, shadowedNames) => {
  if (shadowedNames?.has(name)) return false;
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.txClosures.has(name)) return true;
    if (cur.excludedNonDbSessions.has(name)) return false;
    cur = cur.parent;
  }
  return false;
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
 * 向上查找声明了 `name` 所在的最近作用域，若未声明则返回当前作用域。
 * 用于 `if (session) query.session(session)` 将 `if` 分支内的延迟绑定回写到外层 `query` 的作用域。
 *
 * @param {Scope} scope
 * @param {string} name
 */
const markTxCarrierOnOwningScope = (scope, name) => {
  /** @type {Scope | null} */
  let cur = scope;
  while (cur) {
    if (cur.lazyQueryBuilders.has(name) || cur.txCarriers.has(name)) {
      cur.txCarriers.add(name);
      return;
    }
    cur = cur.parent;
  }
  scope.txCarriers.add(name);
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
 * 判断表达式是否携带当前/外层作用域的事务会话、tx 载体或捕获了事务会话的局部闭包调用。
 *
 * @param {import('typescript').Node} root
 * @param {Scope} scope
 * @param {import('typescript')} ts
 * @param {{ enterCallbacks: boolean; ignoreNewTxCallbacks?: boolean; skipAwaited?: boolean }} opts
 * @returns {boolean}
 */
const expressionCarriesTx = (root, scope, ts, opts) => {
  let found = false;

  /**
   * @param {import('typescript').Node} node
   * @param {Set<string>} shadowed
   */
  const visit = (node, shadowed) => {
    if (found || !node) return;
    if (ts.isTypeNode(node)) return;
    if (opts.skipAwaited && ts.isAwaitExpression(node)) return;
    // `cond ? a : b` 构造变量值时，只检查结果分支 `a` / `b`，不因条件表达式中的守卫变量误染结果变量
    if (opts.skipAwaited && ts.isConditionalExpression(node)) {
      visit(node.whenTrue, shadowed);
      if (!found) visit(node.whenFalse, shadowed);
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

    // 跳过集合/日志等同步辅助方法调用（如 `nativeSessionRegistry.get(tx)` 不应将返回值视为 txCarrier）
    if (ts.isCallExpression(node)) {
      const calleeName = getCalleeName(node.expression, ts);
      if (calleeName && COLLECTION_AND_SYNC_BOOKKEEPING.has(calleeName) && !opts.enterCallbacks) {
        return;
      }

      // 调用捕获了外层事务会话的局部闭包（如 `find(skillId)`）
      if (ts.isIdentifier(node.expression) && isTxClosure(scope, node.expression.text, shadowed)) {
        found = true;
        return;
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
          found = true;
          return;
        }
      }

      // DAL `this.txOpts(tx)` / `this.db(tx)` / `this.readDb({ tx })` / `this.readOpts({ tx })`
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        DAL_TX_FACTORY_METHODS.has(node.expression.name.text)
      ) {
        const methodName = node.expression.name.text;
        if (methodName === 'txOpts' || methodName === 'db') {
          const arg = node.arguments[0];
          if (arg && !isNullOrUndefinedExpr(arg, ts)) {
            if (!(ts.isIdentifier(arg) && shadowed.has(arg.text))) {
              found = true;
              return;
            }
          }
        }
        for (const arg of node.arguments) {
          visit(arg, shadowed);
          if (found) return;
        }
        return;
      }
    }

    // 对象字面量属性 `{ session }`, `{ session: s }`, `{ tx }`, `{ tx: t }`
    if (ts.isShorthandPropertyAssignment(node) && TX_PROP_KEY_RE.test(node.name.text)) {
      const name = node.name.text;
      if (!shadowed.has(name) && !isExcludedNonDbSession(scope, name)) {
        found = true;
        return;
      }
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
            found = true;
            return;
          }
        } else {
          found = true;
          return;
        }
      }
    }

    // 属性访问 `options.tx` / `params.clientSession` / `params.mongoSession`
    if (
      ts.isPropertyAccessExpression(node) &&
      /^(tx|clientSession|mongoSession)$/.test(node.name.text)
    ) {
      found = true;
      return;
    }

    if (ts.isIdentifier(node) && isStandaloneOrSessionValueUse(node, ts)) {
      const name = node.text;
      if (isTxCarrier(scope, name, shadowed)) {
        found = true;
        return;
      }
      if (
        (STRICT_TX_IDENT_RE.test(name) || name === 'session') &&
        !shadowed.has(name) &&
        !isExcludedNonDbSession(scope, name)
      ) {
        found = true;
        return;
      }
    }

    ts.forEachChild(node, (child) => visit(child, shadowed));
  };

  visit(root, new Set());
  return found;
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
 * 判断调用是否为 Mongoose / Kysely 惰性查询构建器（未 `.exec()` / `await` 时不会立刻发网络请求）。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 */
const isLazyQueryBuilderCall = (call, scope, ts) => {
  const calleeName = getCalleeName(call.expression, ts);
  if (calleeName && LAZY_QUERY_BUILDER_CONSTRUCTORS.has(calleeName)) {
    return true;
  }
  if (calleeName && LAZY_QUERY_BUILDER_MUTATORS.has(calleeName) && ts.isPropertyAccessExpression(call.expression)) {
    const rootName = getRootIdentifierName(call.expression.expression, ts);
    if (rootName && isLazyQueryBuilder(scope, rootName)) {
      return true;
    }
    // 链式 `Model.find(...).session(s).lean()` 也由惰性查询构建器起头
    let cur = unwrapTransparentExpr(call.expression.expression, ts);
    while (ts.isCallExpression(cur)) {
      const innerName = getCalleeName(cur.expression, ts);
      if (innerName && LAZY_QUERY_BUILDER_CONSTRUCTORS.has(innerName)) return true;
      if (ts.isPropertyAccessExpression(cur.expression)) {
        cur = unwrapTransparentExpr(cur.expression.expression, ts);
      } else {
        break;
      }
    }
  }
  return false;
};

/**
 * 判断表达式是否为一个真正的事务数据库读写调用（排除同步 helper、生命周期、事务包装函数和集合操作）。
 *
 * @param {import('typescript').CallExpression} call
 * @param {Scope} scope
 * @param {import('typescript')} ts
 */
const isTxIoOperationCall = (call, scope, ts) => {
  if (!isOutermostChainedCall(call, ts)) return false;

  const calleeName = getCalleeName(call.expression, ts);
  if (calleeName && NON_IO_TX_HELPERS.has(calleeName)) return false;

  if (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'Promise' &&
    PROMISE_COMBINATOR_METHODS.has(call.expression.name.text)
  ) {
    return false;
  }

  // `session.<lifecycle>()` 属于会话控制方法
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'session'
  ) {
    return false;
  }

  // `query.session(s)` 属于给查询构建器绑定会话，本身不触发 I/O（其目标 `query` 已由 scanExpression 标记为 txCarrier）
  if (ts.isPropertyAccessExpression(call.expression) && calleeName === 'session') {
    return false;
  }

  // 对惰性查询对象做配置方法调用（如 `query.limit(10)` / `query.read('primary')`）本身不触发 I/O
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    calleeName &&
    LAZY_QUERY_BUILDER_MUTATORS.has(calleeName)
  ) {
    const rootName = getRootIdentifierName(call.expression.expression, ts);
    if (rootName && isLazyQueryBuilder(scope, rootName) && calleeName !== 'lean') {
      return false;
    }
  }

  return expressionCarriesTx(call, scope, ts, { enterCallbacks: false, skipAwaited: true });
};

/**
 * 判断一个函数声明/箭头函数是否在函数体内使用了外层事务会话（用于识别 `const find = async () => ...session...`）。
 *
 * @param {import('typescript').FunctionLikeDeclaration} fn
 * @param {Scope} outerScope
 * @param {import('typescript')} ts
 */
const functionCapturesOuterTx = (fn, outerScope, ts) => {
  if (!fn.body) return false;
  const paramNames = collectParamNames(fn, ts);
  // 若函数自己显式接收 session/tx 参数，则是否携带事务由调用点实参决定，不无条件标为外层闭包
  for (const p of paramNames) {
    if (TX_PROP_KEY_RE.test(p)) return false;
  }
  let captured = false;
  /** @param {import('typescript').Node} node @param {Set<string>} shadowed */
  const walk = (node, shadowed) => {
    if (captured || !node || ts.isTypeNode(node)) return;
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
      if (arg && ts.isIdentifier(arg) && isTxCarrier(outerScope, arg.text, shadowed)) {
        captured = true;
        return;
      }
    }
    if (ts.isIdentifier(node) && isStandaloneOrSessionValueUse(node, ts)) {
      if (
        isTxCarrier(outerScope, node.text, shadowed) ||
        isTxClosure(outerScope, node.text, shadowed)
      ) {
        captured = true;
        return;
      }
    }
    ts.forEachChild(node, (child) => walk(child, shadowed));
  };
  walk(fn.body, paramNames);
  return captured;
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
        if (newTxCb && index === 0) {
          fnScope.txCarriers.add(name);
          return;
        }
        if (isDirectDbTxType(paramTypeText)) {
          fnScope.txCarriers.add(name);
          return;
        }
        if (name === 'session' && isDirectNonDbSessionType(paramTypeText)) {
          fnScope.excludedNonDbSessions.add(name);
          return;
        }
        if (STRICT_TX_IDENT_RE.test(name) || name === 'session') {
          fnScope.txCarriers.add(name);
        }
        return;
      }

      if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const localName = el.name.text;
          const propName =
            el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
          const propTypeText = findPropertyTypeText(param.type, propName, sf, ts);

          if (isDirectDbTxType(propTypeText)) {
            fnScope.txCarriers.add(localName);
            continue;
          }
          if (propName === 'session' && isDirectNonDbSessionType(propTypeText)) {
            fnScope.excludedNonDbSessions.add(localName);
            continue;
          }
          if (TX_PROP_KEY_RE.test(propName)) {
            fnScope.txCarriers.add(localName);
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
    const cbScope = createScope(outerScope);
    for (const p of collectParamNames(cb, ts)) {
      if (!STRICT_TX_IDENT_RE.test(p)) cbScope.excludedNonDbSessions.add(p);
    }
    let hit = false;
    /** @param {import('typescript').Node} n */
    const walk = (n) => {
      if (hit || !n || ts.isTypeNode(n)) return;
      if (isFunctionLikeNode(n, ts) && n !== cb) return;
      if (ts.isCallExpression(n) && isTxIoOperationCall(n, cbScope, ts)) {
        hit = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(cb.body);
    return hit;
  };

  /**
   * @param {import('typescript').Node} root
   * @param {Scope} scope
   * @param {{ checkOverlap?: boolean }} [opts]
   */
  const scanExpression = (root, scope, opts = {}) => {
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      if (!node || ts.isTypeNode(node)) return;

      if (isFunctionLikeNode(node, ts)) {
        analyzeFunction(/** @type {import('typescript').FunctionLikeDeclaration} */ (node), scope);
        return;
      }

      if (ts.isAwaitExpression(node)) {
        const inner = unwrapTransparentExpr(node.expression, ts);
        if (ts.isIdentifier(inner) && scope.pendingTxOps.has(inner.text)) {
          scope.pendingTxOps.delete(inner.text);
        }
      }

      if (ts.isCallExpression(node)) {
        const calleeName = getCalleeName(node.expression, ts);

        // `query.session(session)` 延迟绑定：将 `query` 标记为 txCarrier（回写到其声明作用域）
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'session'
        ) {
          const arg = node.arguments[0];
          if (arg && !isNullOrUndefinedExpr(arg, ts)) {
            const rootName = getRootIdentifierName(node.expression.expression, ts);
            if (rootName) {
              markTxCarrierOnOwningScope(scope, rootName);
            }
          }
        }

        // 1) Promise.all / allSettled / race / any
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'Promise' &&
          PROMISE_COMBINATOR_METHODS.has(node.expression.name.text)
        ) {
          if (
            node.arguments.some((arg) =>
              expressionCarriesTx(arg, scope, ts, {
                enterCallbacks: true,
                ignoreNewTxCallbacks: true
              })
            )
          ) {
            report(node, scope);
          }
        }

        // 2) batchRun / batchRunSettled
        if (
          calleeName &&
          BATCH_COMBINATOR_NAMES.has(calleeName) &&
          ts.isIdentifier(node.expression)
        ) {
          if (
            node.arguments.some((arg) =>
              expressionCarriesTx(arg, scope, ts, {
                enterCallbacks: true,
                ignoreNewTxCallbacks: true
              })
            )
          ) {
            report(node, scope);
          }
        }

        // 3) arr.forEach(async (...) => ...tx...)
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'forEach' &&
          node.arguments[0] &&
          isAsyncFunction(node.arguments[0], ts) &&
          expressionCarriesTx(node.arguments[0], scope, ts, {
            enterCallbacks: true,
            ignoreNewTxCallbacks: true
          })
        ) {
          report(node, scope);
        }

        // 4) arr.map / flatMap 急切发起事务读写操作
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'map' || node.expression.name.text === 'flatMap') &&
          node.arguments[0] &&
          isFunctionLikeNode(node.arguments[0], ts)
        ) {
          const cb = /** @type {import('typescript').FunctionLikeDeclaration} */ (node.arguments[0]);
          if (!isNewTransactionCallback(cb, ts) && callbackStartsTxIoOperation(cb, scope)) {
            report(node, scope);
          }
        }

        // 5) arr.push(op({ session })) / arr.unshift(op({ session })) 收集急切事务 Promise（放行 await 结果与惰性 thunk）
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'push' || node.expression.name.text === 'unshift')
        ) {
          for (const arg of node.arguments) {
            const unwrappedArg = unwrapTransparentExpr(arg, ts);
            if (ts.isCallExpression(unwrappedArg) && isTxIoOperationCall(unwrappedArg, scope, ts)) {
              report(node, scope);
              break;
            }
          }
        }

        // 6) 若当前作用域已有未 `await` 的挂起事务操作，再启动新的事务读写即构成重叠并发
        if (
          opts.checkOverlap &&
          scope.pendingTxOps.size > 0 &&
          isTxIoOperationCall(node, scope, ts)
        ) {
          report(node, scope);
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(root);
  };

  /**
   * @param {import('typescript').NodeArray<import('typescript').Statement>} statements
   * @param {Scope} scope
   */
  const analyzeStatements = (statements, scope) => {
    // 预扫描同级函数声明，支持先调用后声明的局部闭包 helper
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && functionCapturesOuterTx(stmt, scope, ts)) {
        scope.txClosures.add(stmt.name.text);
      }
    }

    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!decl.initializer) continue;
          const init = decl.initializer;
          const declTypeText = decl.type ? decl.type.getText(sf) : null;
          const unwrapped = unwrapTransparentExpr(init, ts);

          // 局部函数表达式/箭头函数捕获外层事务会话 -> 登记为 txClosure，供后续并发调用检测
          if (ts.isIdentifier(decl.name) && isFunctionLikeNode(unwrapped, ts)) {
            const fn = /** @type {import('typescript').FunctionLikeDeclaration} */ (unwrapped);
            if (functionCapturesOuterTx(fn, scope, ts)) {
              scope.txClosures.add(decl.name.text);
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
              scope.txCarriers.add(varName);
              continue;
            }
            if (ts.isAwaitExpression(unwrapped)) {
              const awaitedInner = unwrapTransparentExpr(unwrapped.expression, ts);
              if (
                ts.isCallExpression(awaitedInner) &&
                getCalleeName(awaitedInner.expression, ts) === 'startSession'
              ) {
                scope.txCarriers.add(varName);
              } else if (varName === 'session') {
                scope.excludedNonDbSessions.add(varName);
              }
              continue;
            }

            // 识别惰性查询构建器（如 `const query = Model.find(...)`）
            if (ts.isCallExpression(unwrapped) && isLazyQueryBuilderCall(unwrapped, scope, ts)) {
              scope.lazyQueryBuilders.add(varName);
              if (expressionCarriesTx(unwrapped, scope, ts, { enterCallbacks: false, skipAwaited: true })) {
                scope.txCarriers.add(varName);
              }
              continue;
            }

            // 未 await 的急切事务 I/O 调用 -> 记录为 pendingTxOps（注意 `skipAwaited` 确保不会误伤三元/括号内的 await 结果）
            if (ts.isCallExpression(unwrapped) && isTxIoOperationCall(unwrapped, scope, ts)) {
              scope.pendingTxOps.set(varName, decl);
              scope.txCarriers.add(varName);
              continue;
            }

            // 同步构造的 tx 载体（`const opts = this.readOpts({ tx })`、`const executor = this.db(tx)`、
            // `const ctx = { teamId, session }`、`const s = session`、`const tx = bridge...(session)`）
            if (expressionCarriesTx(unwrapped, scope, ts, { enterCallbacks: false, skipAwaited: true })) {
              scope.txCarriers.add(varName);
            }
          } else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              const localName = el.name.text;
              const propName =
                el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
              if (
                TX_PROP_KEY_RE.test(propName) &&
                !isExcludedNonDbSession(scope, propName) &&
                expressionCarriesTx(init, scope, ts, { enterCallbacks: false, skipAwaited: true })
              ) {
                scope.txCarriers.add(localName);
              }
            }
          }
        }
        continue;
      }

      if (ts.isExpressionStatement(stmt)) {
        const expr = unwrapTransparentExpr(stmt.expression, ts);
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        // 裸执行未 `await` 的急切事务读写调用（放行惰性查询配置如 `query.session(s)` / `query.limit(10)`）
        if (
          ts.isCallExpression(expr) &&
          !isLazyQueryBuilderCall(expr, scope, ts) &&
          isTxIoOperationCall(expr, scope, ts)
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
        continue;
      }

      if (ts.isBlock(stmt)) {
        analyzeStatements(stmt.statements, createScope(scope));
        continue;
      }

      if (ts.isIfStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        analyzeBranch(stmt.thenStatement, scope);
        if (stmt.elseStatement) analyzeBranch(stmt.elseStatement, scope);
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
        analyzeBranch(stmt.statement, scope);
        continue;
      }

      if (ts.isTryStatement(stmt)) {
        analyzeStatements(stmt.tryBlock.statements, createScope(scope));
        if (stmt.catchClause) {
          analyzeStatements(stmt.catchClause.block.statements, createScope(scope));
        }
        if (stmt.finallyBlock) {
          analyzeStatements(stmt.finallyBlock.statements, createScope(scope));
        }
        continue;
      }

      if (ts.isSwitchStatement(stmt)) {
        scanExpression(stmt.expression, scope, { checkOverlap: true });
        for (const clause of stmt.caseBlock.clauses) {
          analyzeStatements(clause.statements, createScope(scope));
        }
        continue;
      }

      if (ts.isFunctionDeclaration(stmt)) {
        analyzeFunction(stmt, scope);
        continue;
      }

      scanExpression(stmt, scope, { checkOverlap: true });
    }
  };

  /**
   * @param {import('typescript').Statement} stmt
   * @param {Scope} parentScope
   */
  const analyzeBranch = (stmt, parentScope) => {
    if (ts.isBlock(stmt)) {
      analyzeStatements(stmt.statements, createScope(parentScope));
    } else {
      analyzeStatements(ts.factory.createNodeArray([stmt]), createScope(parentScope));
    }
  };

  /**
   * @param {import('typescript').FunctionLikeDeclaration} fn
   * @param {Scope} parentScope
   */
  const analyzeFunction = (fn, parentScope) => {
    if (!fn.body) return;
    const fnScope = createScope(parentScope);
    seedFunctionParams(fn, fnScope);
    if (ts.isBlock(fn.body)) {
      analyzeStatements(fn.body.statements, fnScope);
    } else {
      scanExpression(fn.body, fnScope, { checkOverlap: false });
    }
  };

  const rootScope = createScope(null);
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
