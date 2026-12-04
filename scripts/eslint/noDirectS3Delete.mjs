// @ts-check

/**
 * 静态拦截业务代码直接物理删除 S3 对象或绕过 TTL Outbox 直接向删除队列投递任务：
 * - 单出口约束：仅允许 `common/s3/lifecycle/cleanup.ts` 投递 `addS3DelJob`、
 *   仅允许 `common/s3/queue/delete.ts` 执行业务物理 S3 删除（以及配置探针/健康检查/历史迁移任务白名单）；
 * - 所有业务删除（单 key / 批量 keys / 前缀 prefix，延迟或 0s 即时冲刷）必须统一走
 *   `scheduleS3Deletion` / `scheduleAvatarDeletion` / `deleteAvatar` / `refreshAvatar` / `scheduleChatFilesDeletionByPrefix`。
 */

export const NO_DIRECT_S3_DELETE_MESSAGE =
  '禁止业务代码直接物理删除 S3 对象或直接投递删除队列；请统一通过 scheduleS3Deletion（单 key / 批量 keys / 前缀 prefix）或头像/会话删除门面走 TTL Outbox，单出口仅限 common/s3/lifecycle/dispatcher.ts 与 common/s3/queue/delete.ts。';

const FAST_PATH_RE =
  /(addS3DelJob|s3FileDeleteMQService|removeObject|deleteObject|deleteObjects|deleteObjectsByMultiKeys|deleteObjectsByRawKeys|deleteObjectsByPrefix|deleteArchiveObject|addDeleteJob)/;

const S3_SOURCE_FACTORY_RE = /^getS3[A-Z]\w*(Source|Bucket)$/;
const S3_CONSTRUCTOR_RE = /^S3[A-Z]\w*(Bucket|Source)$/;
const S3_TYPE_NAME_RE = /^(S3[A-Z]\w*(Bucket|Source)|IStorage|StorageClient)$/;
const S3_GLOBAL_BUCKET_PROP_RE = /^(s3BucketMap|[a-z]\w*Bucket)$/;

/** 无论接收者为何，只要调用即命中 S3 直接删除/入队。 */
const UNCONDITIONAL_DELETE_FUNCTIONS = new Set(['addS3DelJob']);

/** S3 专属批量/前缀/归档删除方法名，任意接收者调用均命中。 */
const UNCONDITIONAL_S3_DELETE_METHODS = new Set([
  'addS3DelJob',
  'deleteObjectsByMultiKeys',
  'deleteObjectsByRawKeys',
  'deleteObjectsByPrefix',
  'deleteArchiveObject'
]);

/** 需结合 S3 接收者（Bucket/Source/Client/`this`）判定的删除方法，避免误伤非 S3 同名方法。 */
const RECEIVER_SCOPED_S3_DELETE_METHODS = new Set([
  'removeObject',
  'deleteObject',
  'deleteObjects',
  'addDeleteJob'
]);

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
 * 收集函数参数或解构模式中的绑定标识符及类型判定。
 *
 * @param {any} pattern
 * @param {Array<{ name: string; isS3: boolean }>} out
 */
const collectPatternBindings = (pattern, out) => {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push({ name: pattern.name, isS3: isS3TypeAnnotation(pattern.typeAnnotation) });
      return;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternBindings(pattern.argument, out);
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el) collectPatternBindings(el, out);
      }
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          collectPatternBindings(prop.argument, out);
        } else {
          collectPatternBindings(prop.value, out);
        }
      }
      return;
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

    /** @type {Array<Map<string, boolean>>} */
    const s3BindingScopes = [new Map()];
    /** @type {boolean[]} */
    const s3ClassStack = [];
    /** @type {Set<string>} */
    const storageFactoryNames = new Set();
    /** @type {Set<string>} */
    const storageNamespaceNames = new Set();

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

    const isInsideS3Class = () => s3ClassStack.some(Boolean);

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
      }
    };

    const enterClass = (/** @type {any} */ node) => {
      s3ClassStack.push(isS3ClassNode(node));
    };
    const exitClass = () => {
      s3ClassStack.pop();
    };

    return {
      ImportDeclaration: (node) => {
        if (node.source?.value !== '@fastgpt-sdk/storage') return;
        for (const spec of node.specifiers ?? []) {
          if (
            spec.type === 'ImportSpecifier' &&
            spec.imported?.type === 'Identifier' &&
            spec.imported.name === 'createStorage' &&
            spec.local?.type === 'Identifier'
          ) {
            storageFactoryNames.add(spec.local.name);
          } else if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.type === 'Identifier') {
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
          return;
        }
        /** @type {Array<{ name: string; isS3: boolean }>} */
        const bindings = [];
        collectPatternBindings(node.id, bindings);
        for (const binding of bindings) {
          setBinding(binding.name, binding.isS3);
        }
      },

      CallExpression: (node) => {
        const callee = unwrapExpr(node.callee);
        if (!callee) return;

        if (callee.type === 'Identifier' && UNCONDITIONAL_DELETE_FUNCTIONS.has(callee.name)) {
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
            obj.name === 's3FileDeleteMQService'
          ) {
            context.report({ node, message: NO_DIRECT_S3_DELETE_MESSAGE });
            return;
          }

          if (UNCONDITIONAL_S3_DELETE_METHODS.has(propName)) {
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
