// @ts-check

/**
 * 静态拦截业务代码直接物理删除 S3 对象或绕过 TTL Outbox 直接向删除队列投递/冲刷任务：
 * - 单出口约束：仅允许 `common/s3/lifecycle/dispatcher.ts` 投递 `addS3DelJob`、
 *   仅允许 `common/s3/queue/delete.ts` 执行业务物理 S3 删除（以及配置探针/健康检查/历史迁移任务白名单）；
 *   `flushS3TtlRecords` 仅限 `common/s3/utils.ts`（与底层基类/调度器）调用，`dispatchS3TtlRecord` 仅限 `common/s3/lifecycle/cleanup.ts` 调用；
 * - 所有业务删除（单 key / 批量 keys / 前缀 prefix / 批量 prefixes，延迟或 0s 即时冲刷）必须统一走
 *   `scheduleS3Deletion` / `scheduleAvatarDeletion` / `deleteAvatar` / `refreshAvatar` / `scheduleChatFilesDeletionByPrefix(es)`。
 */

export const NO_DIRECT_S3_DELETE_MESSAGE =
  '禁止业务代码直接物理删除 S3 对象或直接投递删除队列；请统一通过 scheduleS3Deletion（单 key / 批量 keys / 前缀 prefix / prefixes）或头像/会话删除门面走 TTL Outbox，单出口仅限 common/s3/lifecycle/dispatcher.ts 与 common/s3/queue/delete.ts。';

const FAST_PATH_RE =
  /(addS3DelJob|s3FileDeleteMQService|flushS3TtlRecords|dispatchS3TtlRecord|removeObject|deleteObject|deleteObjects|deleteObjectsByMultiKeys|deleteObjectsByRawKeys|deleteObjectsByPrefix)/;

const S3_SOURCE_FACTORY_RE = /^getS3[A-Z]\w*(Source|Bucket)$/;
const S3_CONSTRUCTOR_RE = /^S3[A-Z]\w*(Bucket|Source)$/;
const S3_TYPE_NAME_RE = /^(S3[A-Z]\w*(Bucket|Source)|IStorage|StorageClient)$/;
const S3_GLOBAL_BUCKET_PROP_RE = /^(s3BucketMap|[a-z]\w*Bucket)$/;

/** S3 专属批量/前缀删除方法名，任意接收者调用均命中。 */
const UNCONDITIONAL_S3_DELETE_METHODS = new Set([
  'addS3DelJob',
  'flushS3TtlRecords',
  'dispatchS3TtlRecord',
  'deleteObjectsByMultiKeys',
  'deleteObjectsByRawKeys',
  'deleteObjectsByPrefix'
]);

/** 需结合 S3 接收者（Bucket/Source/Client/`this`）判定的删除方法，避免误伤非 S3 同名方法。 */
const RECEIVER_SCOPED_S3_DELETE_METHODS = new Set(['removeObject', 'deleteObject', 'deleteObjects']);

const MQ_ENQUEUE_METHODS = new Set(['add', 'addBulk']);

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
 * 检查 TS 类型注解是否指向 S3 Bucket / Source / Storage Client。
 *
 * @param {any} typeAnnotation
 * @returns {boolean}
 */
const isS3TypeAnnotation = (typeAnnotation) => {
  const tsType = typeAnnotation?.typeAnnotation ?? typeAnnotation;
  if (!tsType) return false;
  if (tsType.type === 'TSTypeReference') {
    const typeName = tsType.typeName;
    if (typeName?.type === 'Identifier' && S3_TYPE_NAME_RE.test(typeName.name)) {
      return true;
    }
    if (
      typeName?.type === 'TSQualifiedName' &&
      typeName.right?.type === 'Identifier' &&
      S3_TYPE_NAME_RE.test(typeName.right.name)
    ) {
      return true;
    }
  }
  if (tsType.type === 'TSUnionType' || tsType.type === 'TSIntersectionType') {
    return tsType.types.some((item) => isS3TypeAnnotation(item));
  }
  return false;
};

/**
 * 从对象字面量类型注解（`{ bucket: S3PrivateBucket }`）提取各属性是否为 S3 类型。
 *
 * @param {any} typeAnnotation
 * @returns {Map<string, boolean>}
 */
const extractObjectTypeS3Props = (typeAnnotation) => {
  /** @type {Map<string, boolean>} */
  const map = new Map();
  const tsType = typeAnnotation?.typeAnnotation ?? typeAnnotation;
  if (!tsType) return map;
  if (tsType.type === 'TSTypeLiteral') {
    for (const member of tsType.members ?? []) {
      if (member.type !== 'TSPropertySignature') continue;
      const keyName =
        member.key?.type === 'Identifier'
          ? member.key.name
          : member.key?.type === 'Literal' && typeof member.key.value === 'string'
            ? member.key.value
            : undefined;
      if (keyName) {
        map.set(keyName, isS3TypeAnnotation(member.typeAnnotation));
      }
    }
  } else if (tsType.type === 'TSIntersectionType') {
    for (const item of tsType.types ?? []) {
      for (const [key, value] of extractObjectTypeS3Props(item)) {
        if (value) map.set(key, true);
      }
    }
  }
  return map;
};

/**
 * 收集函数参数或解构模式中的绑定标识符及类型判定。
 *
 * @param {any} pattern
 * @param {Array<{ name: string; isS3: boolean }>} out
 * @param {boolean} [inheritedIsS3]
 */
const collectPatternBindings = (pattern, out, inheritedIsS3 = false) => {
  if (!pattern) return;
  switch (pattern.type) {
    case 'TSParameterProperty':
      collectPatternBindings(pattern.parameter, out, inheritedIsS3);
      return;
    case 'Identifier':
      out.push({
        name: pattern.name,
        isS3: inheritedIsS3 || isS3TypeAnnotation(pattern.typeAnnotation)
      });
      return;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out, inheritedIsS3);
      return;
    case 'RestElement':
      collectPatternBindings(pattern.argument, out, false);
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el) collectPatternBindings(el, out, false);
      }
      return;
    case 'ObjectPattern': {
      const propTypes = extractObjectTypeS3Props(pattern.typeAnnotation);
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          collectPatternBindings(prop.argument, out, false);
        } else {
          const propKey =
            !prop.computed && prop.key?.type === 'Identifier'
              ? prop.key.name
              : prop.key?.type === 'Literal' && typeof prop.key.value === 'string'
                ? prop.key.value
                : undefined;
          const propIsS3 = propKey ? propTypes.get(propKey) === true : false;
          collectPatternBindings(prop.value, out, propIsS3);
        }
      }
      return;
    }
    default:
      return;
  }
};

/**
 * 判断类声明/表达式是否属于 S3 Bucket 或 S3 Source 继承体系。
 *
 * @param {any} classNode
 * @returns {boolean}
 */
const isS3ClassNode = (classNode) => {
  if (classNode.id?.type === 'Identifier' && S3_CONSTRUCTOR_RE.test(classNode.id.name)) {
    return true;
  }
  const superClass = unwrapExpr(classNode.superClass);
  if (superClass?.type === 'Identifier' && S3_CONSTRUCTOR_RE.test(superClass.name)) {
    return true;
  }
  return false;
};

/** @type {import('eslint').Rule.RuleModule} */
export const noDirectS3DeleteRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct S3 physical object deletion or delete-queue enqueueing outside the S3 TTL Outbox dispatcher/worker'
    },
    schema: []
  },
  create: (context) => {
    const sourceText = context.sourceCode?.text ?? context.getSourceCode().text;
    if (!FAST_PATH_RE.test(sourceText)) {
      return {};
    }

    const normalizedFilename = (context.filename ?? context.getFilename?.() ?? '').replace(
      /\\/g,
      '/'
    );
    const allowFlushS3TtlRecords = normalizedFilename.endsWith('/common/s3/utils.ts');
    const allowDispatchS3TtlRecord = normalizedFilename.endsWith('/common/s3/lifecycle/cleanup.ts');

    /** @type {Array<Map<string, boolean>>} */
    const s3BindingScopes = [new Map()];
    /** @type {Array<Map<string, boolean>>} */
    const mqQueueBindingScopes = [new Map()];
    /** @type {boolean[]} */
    const s3ClassStack = [];
    /** @type {Array<Set<string>>} */
    const classS3FieldStack = [];
    /** @type {Set<string>} */
    const storageFactoryNames = new Set();
    /** @type {Set<string>} */
    const storageNamespaceNames = new Set();
    /** @type {Set<string>} */
    const directDeleteFunctionNames = new Set(['addS3DelJob']);
    if (!allowFlushS3TtlRecords) {
      directDeleteFunctionNames.add('flushS3TtlRecords');
    }
    if (!allowDispatchS3TtlRecord) {
      directDeleteFunctionNames.add('dispatchS3TtlRecord');
    }
    /** @type {Set<string>} */
    const deleteMqServiceNames = new Set(['s3FileDeleteMQService']);

    const pushScope = () => {
      s3BindingScopes.push(new Map());
      mqQueueBindingScopes.push(new Map());
    };
    const popScope = () => {
      s3BindingScopes.pop();
      mqQueueBindingScopes.pop();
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
     * @param {boolean} isQueue
     */
    const setMqQueueBinding = (name, isQueue) => {
      mqQueueBindingScopes[mqQueueBindingScopes.length - 1]?.set(name, isQueue);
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
     * @param {string} name
     * @returns {boolean}
     */
    const isMqQueueIdentifier = (name) => {
      for (let i = mqQueueBindingScopes.length - 1; i >= 0; i--) {
        const scope = mqQueueBindingScopes[i];
        if (scope.has(name)) {
          return scope.get(name) === true;
        }
      }
      return false;
    };

    const isInsideS3Class = () => s3ClassStack.some(Boolean);

    /**
     * 判断表达式是否代表 `s3FileDeleteMQService.getQueue()` 队列实例。
     *
     * @param {any} node
     * @returns {boolean}
     */
    const isDeleteMqQueueExpr = (node) => {
      const expr = unwrapExpr(node);
      if (!expr) return false;
      if (expr.type === 'Identifier') {
        return isMqQueueIdentifier(expr.name);
      }
      if (expr.type === 'CallExpression') {
        const callee = unwrapExpr(expr.callee);
        if (
          callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 'getQueue'
        ) {
          const obj = unwrapExpr(callee.object);
          return obj?.type === 'Identifier' && deleteMqServiceNames.has(obj.name);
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

      if (expr.type === 'ThisExpression') {
        return isInsideS3Class();
      }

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
          (S3_SOURCE_FACTORY_RE.test(callee.property.name) ||
            (callee.property.name === 'createStorage' &&
              callee.object?.type === 'Identifier' &&
              storageNamespaceNames.has(callee.object.name)))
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

      if (expr.type === 'MemberExpression') {
        if (
          !expr.computed &&
          expr.object?.type === 'ThisExpression' &&
          expr.property?.type === 'Identifier' &&
          classS3FieldStack[classS3FieldStack.length - 1]?.has(expr.property.name)
        ) {
          return true;
        }
        if (
          !expr.computed &&
          expr.property?.type === 'Identifier' &&
          (expr.property.name === 'client' || expr.property.name === 'externalClient')
        ) {
          return isS3ReceiverExpr(expr.object);
        }
        // global.s3BucketMap[bucket] / global.privateBucket / global.sandboxBucket 等
        if (
          !expr.computed &&
          expr.object?.type === 'Identifier' &&
          (expr.object.name === 'global' || expr.object.name === 'globalThis') &&
          expr.property?.type === 'Identifier' &&
          S3_GLOBAL_BUCKET_PROP_RE.test(expr.property.name)
        ) {
          return true;
        }
        if (expr.computed && isS3ReceiverExpr(expr.object)) {
          return true;
        }
      }

      return false;
    };

    /** @param {any} fnNode */
    const enterFunction = (fnNode) => {
      pushScope();
      /** @type {Array<{ name: string; isS3: boolean }>} */
      const bindings = [];
      for (const param of fnNode.params ?? []) {
        collectPatternBindings(param, bindings);
      }
      for (const binding of bindings) {
        setBinding(binding.name, binding.isS3);
        setMqQueueBinding(binding.name, false);
      }
    };

    const enterClass = (/** @type {any} */ node) => {
      s3ClassStack.push(isS3ClassNode(node));
      /** @type {Set<string>} */
      const s3Fields = new Set();
      for (const member of node.body?.body ?? []) {
        if (
          member.type === 'PropertyDefinition' &&
          !member.computed &&
          member.key?.type === 'Identifier'
        ) {
          if (
            isS3TypeAnnotation(member.typeAnnotation) ||
            Boolean(member.value && isS3ReceiverExpr(member.value))
          ) {
            s3Fields.add(member.key.name);
          }
        } else if (
          member.type === 'MethodDefinition' &&
          member.kind === 'constructor' &&
          member.value?.params
        ) {
          for (const param of member.value.params) {
            if (param.type !== 'TSParameterProperty') continue;
            const inner =
              param.parameter?.type === 'AssignmentPattern' ? param.parameter.left : param.parameter;
            if (inner?.type === 'Identifier' && isS3TypeAnnotation(inner.typeAnnotation)) {
              s3Fields.add(inner.name);
            }
          }
        }
      }
      classS3FieldStack.push(s3Fields);
    };
    const exitClass = () => {
      s3ClassStack.pop();
      classS3FieldStack.pop();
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
            } else if (importedName === 'addS3DelJob') {
              directDeleteFunctionNames.add(localName);
            } else if (importedName === 'flushS3TtlRecords' && !allowFlushS3TtlRecords) {
              directDeleteFunctionNames.add(localName);
            } else if (importedName === 'dispatchS3TtlRecord' && !allowDispatchS3TtlRecord) {
              directDeleteFunctionNames.add(localName);
            } else if (importedName === 's3FileDeleteMQService') {
              deleteMqServiceNames.add(localName);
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
      ClassDeclaration: enterClass,
      'ClassDeclaration:exit': exitClass,
      ClassExpression: enterClass,
      'ClassExpression:exit': exitClass,
      FunctionDeclaration: enterFunction,
      'FunctionDeclaration:exit': popScope,
      FunctionExpression: enterFunction,
      'FunctionExpression:exit': popScope,
      ArrowFunctionExpression: enterFunction,
      'ArrowFunctionExpression:exit': popScope,

      VariableDeclarator: (node) => {
        if (node.id?.type === 'Identifier') {
          const isS3 =
            isS3TypeAnnotation(node.id.typeAnnotation) ||
            Boolean(node.init && isS3ReceiverExpr(node.init));
          setBinding(node.id.name, isS3);
          setMqQueueBinding(node.id.name, Boolean(node.init && isDeleteMqQueueExpr(node.init)));
          return;
        }
        /** @type {Array<{ name: string; isS3: boolean }>} */
        const bindings = [];
        collectPatternBindings(node.id, bindings);
        for (const binding of bindings) {
          setBinding(binding.name, binding.isS3);
          setMqQueueBinding(binding.name, false);
        }
      },

      CallExpression: (node) => {
        const callee = unwrapExpr(node.callee);
        if (!callee) return;

        if (callee.type === 'Identifier' && directDeleteFunctionNames.has(callee.name)) {
          context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
          return;
        }

        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property?.type === 'Identifier'
        ) {
          const propName = callee.property.name;
          const obj = unwrapExpr(callee.object);

          if (
            propName === 'addJob' &&
            obj?.type === 'Identifier' &&
            deleteMqServiceNames.has(obj.name)
          ) {
            context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
            return;
          }

          if (MQ_ENQUEUE_METHODS.has(propName) && isDeleteMqQueueExpr(callee.object)) {
            context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
            return;
          }

          if (
            UNCONDITIONAL_S3_DELETE_METHODS.has(propName) &&
            !(propName === 'flushS3TtlRecords' && allowFlushS3TtlRecords) &&
            !(propName === 'dispatchS3TtlRecord' && allowDispatchS3TtlRecord)
          ) {
            context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
            return;
          }

          if (RECEIVER_SCOPED_S3_DELETE_METHODS.has(propName) && isS3ReceiverExpr(callee.object)) {
            context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
          }
        }
      }
    };
  }
};
