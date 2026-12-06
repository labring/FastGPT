// @ts-check

/**
 * 静态拦截数据库事务回调（`mongoSessionRun` / `runInTransaction` / `withTransaction`）
 * 词法作用域内的 S3 物理 I/O（上传、拷贝、预签名写、物理删除、异步删除队列派发）：
 * - 写入/拷贝须前置到事务外并携带临时 TTL，事务内仅执行 `removeS3TTL` 转正；
 * - 删除（单 key / 批量 keys / 前缀 prefix）须在事务内通过 `scheduleS3Deletion` / `refreshAvatar` / `deleteAvatar` / `scheduleChatFilesDeletionByPrefix` 写入 TTL Outbox。
 *
 * 声明边界：单文件词法分析不追踪跨文件/跨独立顶层函数调用链，复杂编排由代码规范与审查兜底。
 */

export const NO_S3_IO_IN_TRANSACTION_MESSAGE =
  '禁止在数据库事务回调内直接执行 S3 物理 I/O（上传/拷贝/删除/派发或冲刷删除队列）。写入与拷贝请前置到事务外并携带临时 TTL（事务内仅 removeS3TTL 转正）；删除（单 key / 批量 keys / 前缀 prefix / prefixes）请在事务内通过 scheduleS3Deletion / refreshAvatar / deleteAvatar / scheduleChatFilesDeletionByPrefix(es) 写入 TTL Outbox。';

export const NO_S3_OUTBOX_WITHOUT_TX_MESSAGE =
  '事务回调内调用 S3 Outbox/TTL 写方法必须显式传入当前事务的 tx 或 session，否则将脱离事务落库并在提交前提前冲刷删除。';

const FAST_PATH_RE = /(mongoSessionRun|runInTransaction|withTransaction)/;
const S3_SOURCE_FACTORY_RE = /^getS3[A-Z]\w*Source$/;
const S3_CONSTRUCTOR_RE = /^S3[A-Z]\w*(Bucket|Source)$/;

const TX_WRAPPER_NAMES = new Set(['mongoSessionRun', 'runInTransaction', 'withTransaction']);
const AFTER_COMMIT_NAMES = new Set(['afterCommit', 'afterMongoCommit']);

const S3_PHYSICAL_IO_FUNCTIONS = new Set([
  'addS3DelJob',
  'flushS3TtlRecords',
  'dispatchS3TtlRecord',
  'uploadImage2S3Bucket',
  'prepareS3AvatarCopy',
  'uploadSkillPackage',
  'uploadSkillPackageStream',
  'copySkillPackage'
]);

/** 事务内调用时必须通过对象参数传入指定事务键的函数（函数名 -> 允许的键列表）。 */
const TX_REQUIRED_OBJECT_ARG_FUNCTIONS = new Map([
  ['scheduleS3Deletion', ['tx']],
  ['removeS3TTL', ['tx', 'session']]
]);

/** 事务内调用时必须通过对象参数传入指定事务键的 S3 Source 方法（方法名 -> 允许的键列表）。 */
const TX_REQUIRED_OBJECT_ARG_METHODS = new Map([
  ['scheduleAvatarDeletion', ['tx', 'session']],
  ['scheduleChatFilesDeletionByPrefix', ['tx']],
  ['scheduleChatFilesDeletionByPrefixes', ['tx']]
]);

/** 事务内调用时必须在指定位置参数传入 session 的 S3 Source 方法（方法名 -> session 参数下标）。 */
const TX_REQUIRED_POSITIONAL_ARG_METHODS = new Map([
  ['deleteAvatar', 1],
  ['removeAvatarTTL', 1],
  ['refreshAvatar', 2]
]);

const S3_BUCKET_PHYSICAL_IO_METHODS = new Set([
  'copy',
  'copyAvatar',
  'copyForSiteReference',
  'upload',
  'uploadObject',
  'uploadFileByBody',
  'uploadChatFile',
  'uploadPackage',
  'uploadPackageStream',
  'uploadArchiveStream',
  'addRawTextBuffer',
  'copyObjectInSelfBucket',
  'createUploadAccessUrl',
  'createPresignedPutUrl',
  'createMultipartUploadAccessUrl',
  'createUploadAvatarURL',
  'createUploadDatasetFileURL',
  'createUploadChatFileURL',
  'uploadMultipartPart',
  'completeMultipartUpload',
  'abortMultipartUpload',
  'abortMultipartUploadByUploadId',
  'removeObject',
  'deleteObject',
  'deleteObjects',
  'deleteObjectsByMultiKeys',
  'deleteObjectsByRawKeys',
  'deleteObjectsByPrefix',
  'cleanup'
]);

/**
 * 判断表达式是否为字面 `undefined`。
 *
 * @param {any} node
 * @returns {boolean}
 */
const isUndefinedExpr = (node) => {
  const expr = unwrapExpr(node);
  return !expr || (expr.type === 'Identifier' && expr.name === 'undefined');
};

/**
 * 检查调用的第一个参数对象是否显式传入了任一允许的事务字段（或含展开属性）。
 *
 * @param {any[]} args
 * @param {string[]} requiredKeys
 * @returns {boolean}
 */
const hasRequiredTxProperty = (args, requiredKeys) => {
  if (!args || args.length === 0) return false;
  const firstArg = unwrapExpr(args[0]);
  if (!firstArg || firstArg.type !== 'ObjectExpression') {
    // 非对象字面量参数（如变量透传）无法静态判定，不做误报。
    return !isUndefinedExpr(firstArg);
  }
  for (const prop of firstArg.properties ?? []) {
    if (prop.type === 'SpreadElement') return true;
    if (prop.type !== 'Property') continue;
    const keyName =
      !prop.computed && prop.key?.type === 'Identifier'
        ? prop.key.name
        : prop.key?.type === 'Literal' && typeof prop.key.value === 'string'
          ? prop.key.value
          : undefined;
    if (keyName && requiredKeys.includes(keyName) && !isUndefinedExpr(prop.value)) {
      return true;
    }
  }
  return false;
};

/**
 * @param {any} node
 * @returns {any}
 */
const unwrapExpr = (node) => {
  let current = node;
  while (current) {
    if (
      current.type === 'ChainExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSSatisfiesExpression'
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
};

/**
 * @param {any} callee
 * @returns {string | undefined}
 */
const getCalleeName = (callee) => {
  const target = unwrapExpr(callee);
  if (!target) return undefined;
  if (target.type === 'Identifier') return target.name;
  if (
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.property?.type === 'Identifier'
  ) {
    return target.property.name;
  }
  return undefined;
};

/**
 * 收集函数参数或解构模式中的绑定标识符，用于在当前作用域屏蔽外层同名 S3 变量。
 *
 * @param {any} pattern
 * @param {string[]} out
 */
const collectPatternNames = (pattern, out) => {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el) collectPatternNames(el, out);
      }
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          collectPatternNames(prop.argument, out);
        } else {
          collectPatternNames(prop.value, out);
        }
      }
      return;
    default:
      return;
  }
};

/** @type {import('eslint').Rule.RuleModule} */
export const noS3IoInTransactionRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow S3 physical I/O calls inside database transaction callbacks'
    },
    schema: []
  },
  create: (context) => {
    const sourceText = context.sourceCode?.text ?? context.getSourceCode().text;
    if (!FAST_PATH_RE.test(sourceText)) {
      return {};
    }

    /** @type {Array<'tx' | 'afterCommit' | 'other'>} */
    const functionKindStack = [];
    /** @type {Array<Map<string, boolean>>} */
    const s3BindingScopes = [new Map()];
    /** @type {Set<string>} */
    const storageFactoryNames = new Set();
    /** @type {Set<string>} */
    const storageNamespaceNames = new Set();
    /** @type {Set<string>} */
    const physicalIoFunctionNames = new Set(S3_PHYSICAL_IO_FUNCTIONS);
    /** @type {Map<string, string[]>} */
    const txRequiredObjectArgFnNames = new Map(TX_REQUIRED_OBJECT_ARG_FUNCTIONS);

    const pushScope = () => {
      s3BindingScopes.push(new Map());
    };
    const popScope = () => {
      s3BindingScopes.pop();
    };
    /**
     * @param {string} name
     * @param {boolean} isS3
     */
    const setBinding = (name, isS3) => {
      s3BindingScopes[s3BindingScopes.length - 1]?.set(name, isS3);
    };
    /**
     * @param {string} name
     * @returns {boolean}
     */
    const isS3Identifier = (name) => {
      for (let i = s3BindingScopes.length - 1; i >= 0; i--) {
        const scope = s3BindingScopes[i];
        if (scope.has(name)) {
          return scope.get(name) === true;
        }
      }
      return false;
    };

    /**
     * 判断表达式是否代表 S3 Bucket / Source 实例或其 `.client` / `.externalClient`。
     *
     * @param {any} node
     * @returns {boolean}
     */
    const isS3ReceiverExpr = (node) => {
      const expr = unwrapExpr(node);
      if (!expr) return false;

      if (expr.type === 'Identifier') {
        return isS3Identifier(expr.name);
      }

      if (expr.type === 'CallExpression') {
        const callee = unwrapExpr(expr.callee);
        if (
          callee?.type === 'Identifier' &&
          (S3_SOURCE_FACTORY_RE.test(callee.name) || storageFactoryNames.has(callee.name))
        ) {
          return true;
        }
        if (
          callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 'createStorage' &&
          callee.object?.type === 'Identifier' &&
          storageNamespaceNames.has(callee.object.name)
        ) {
          return true;
        }
      }

      if (expr.type === 'NewExpression') {
        const callee = unwrapExpr(expr.callee);
        if (callee?.type === 'Identifier' && S3_CONSTRUCTOR_RE.test(callee.name)) {
          return true;
        }
      }

      if (
        expr.type === 'MemberExpression' &&
        !expr.computed &&
        expr.property?.type === 'Identifier' &&
        (expr.property.name === 'client' || expr.property.name === 'externalClient')
      ) {
        return isS3ReceiverExpr(expr.object);
      }

      return false;
    };

    /** @returns {boolean} */
    const isInActiveTxCallback = () => {
      for (let i = functionKindStack.length - 1; i >= 0; i--) {
        const kind = functionKindStack[i];
        if (kind === 'afterCommit') return false;
        if (kind === 'tx') return true;
      }
      return false;
    };

    /**
     * @param {any} fnNode
     * @returns {'tx' | 'afterCommit' | 'other'}
     */
    const classifyFunction = (fnNode) => {
      const parent = fnNode.parent;
      if (parent?.type === 'CallExpression' && parent.arguments.includes(fnNode)) {
        const calleeName = getCalleeName(parent.callee);
        if (calleeName && TX_WRAPPER_NAMES.has(calleeName)) {
          return 'tx';
        }
        if (calleeName && AFTER_COMMIT_NAMES.has(calleeName)) {
          return 'afterCommit';
        }
      }
      return 'other';
    };

    /** @param {any} fnNode */
    const enterFunction = (fnNode) => {
      functionKindStack.push(classifyFunction(fnNode));
      pushScope();
      /** @type {string[]} */
      const paramNames = [];
      for (const param of fnNode.params ?? []) {
        collectPatternNames(param, paramNames);
      }
      for (const name of paramNames) {
        setBinding(name, false);
      }
    };

    const exitFunction = () => {
      popScope();
      functionKindStack.pop();
    };

    return {
      ImportDeclaration: (node) => {
        const sourceValue = node.source?.value;
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportSpecifier' && spec.imported?.type === 'Identifier') {
            const importedName = spec.imported.name;
            const localName = spec.local?.type === 'Identifier' ? spec.local.name : undefined;
            if (!localName) continue;
            if (sourceValue === '@fastgpt-sdk/storage' && importedName === 'createStorage') {
              storageFactoryNames.add(localName);
            } else if (S3_PHYSICAL_IO_FUNCTIONS.has(importedName)) {
              physicalIoFunctionNames.add(localName);
            } else if (TX_REQUIRED_OBJECT_ARG_FUNCTIONS.has(importedName)) {
              txRequiredObjectArgFnNames.set(
                localName,
                TX_REQUIRED_OBJECT_ARG_FUNCTIONS.get(importedName) ?? []
              );
            }
          } else if (
            spec.type === 'ImportNamespaceSpecifier' &&
            spec.local?.type === 'Identifier' &&
            sourceValue === '@fastgpt-sdk/storage'
          ) {
            storageNamespaceNames.add(spec.local.name);
          }
        }
      },
      BlockStatement: pushScope,
      'BlockStatement:exit': popScope,
      FunctionDeclaration: enterFunction,
      'FunctionDeclaration:exit': exitFunction,
      FunctionExpression: enterFunction,
      'FunctionExpression:exit': exitFunction,
      ArrowFunctionExpression: enterFunction,
      'ArrowFunctionExpression:exit': exitFunction,

      VariableDeclarator: (node) => {
        if (node.id?.type === 'Identifier') {
          setBinding(node.id.name, Boolean(node.init && isS3ReceiverExpr(node.init)));
          return;
        }
        /** @type {string[]} */
        const names = [];
        collectPatternNames(node.id, names);
        for (const name of names) {
          setBinding(name, false);
        }
      },

      CallExpression: (node) => {
        if (!isInActiveTxCallback()) return;

        const callee = unwrapExpr(node.callee);
        if (!callee) return;

        if (callee.type === 'Identifier') {
          if (physicalIoFunctionNames.has(callee.name)) {
            context.report({
              node,
              message: NO_S3_IO_IN_TRANSACTION_MESSAGE
            });
            return;
          }
          const requiredKeys = txRequiredObjectArgFnNames.get(callee.name);
          if (requiredKeys && !hasRequiredTxProperty(node.arguments, requiredKeys)) {
            context.report({
              node,
              message: NO_S3_OUTBOX_WITHOUT_TX_MESSAGE
            });
          }
          return;
        }

        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property?.type === 'Identifier'
        ) {
          const propName = callee.property.name;
          if (S3_BUCKET_PHYSICAL_IO_METHODS.has(propName) && isS3ReceiverExpr(callee.object)) {
            context.report({
              node,
              message: NO_S3_IO_IN_TRANSACTION_MESSAGE
            });
            return;
          }

          if (isS3ReceiverExpr(callee.object)) {
            const requiredKeys = TX_REQUIRED_OBJECT_ARG_METHODS.get(propName);
            if (requiredKeys && !hasRequiredTxProperty(node.arguments, requiredKeys)) {
              context.report({
                node,
                message: NO_S3_OUTBOX_WITHOUT_TX_MESSAGE
              });
              return;
            }
            const positionalIndex = TX_REQUIRED_POSITIONAL_ARG_METHODS.get(propName);
            if (
              positionalIndex !== undefined &&
              isUndefinedExpr(node.arguments?.[positionalIndex])
            ) {
              context.report({
                node,
                message: NO_S3_OUTBOX_WITHOUT_TX_MESSAGE
              });
            }
          }
        }
      }
    };
  }
};
