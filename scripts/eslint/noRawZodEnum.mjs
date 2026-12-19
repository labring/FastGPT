// @ts-check

import { unwrapExpr } from './astUtils.mjs';

/**
 * ESLint 规则：禁止业务源码裸写 `z.enum()` / `z.nativeEnum()` / 纯字符串字面量 `z.union([z.literal(...), ...])`，
 * 强制统一使用 `@fastgpt/global/common/zod/enum` 中的语义化枚举原语，
 * 并校验 `strictEnum` 在调用处内联提供非空静态字符串 `reason`。
 *
 * 完整判定表（按 ESLint 词法 `Scope.Variable.defs` 顺序无关解析 Zod 来源，局部同名形参/函数遮蔽不误报）：
 * 1. `z.enum(...)` / `zod.enum(...)` / 任意静态 Zod 模块导入与解构绑定（含 `import { default as z } from 'zod'`、
 *    声明后置静态导入、`const { z } = await import('zod')`、`require('zod')`、`z['enum'](...)`、
 *    `import { enum as zEnum } from 'zod'` 及 `const { enum: zEnum } = z`）→ 报 `noRawEnum`
 * 2. 上述等价形式的 `nativeEnum` 调用 → 报 `noNativeEnum`
 * 3. `z.union([z.literal('a'), z.literal('b', { error: '...' }), ...])`（含命名导入/解构 `union` / `literal`，
 *    ≥ 2 个成员且全部成员首参为静态字符串字面量）→ 报 `noStringLiteralUnion`（保留数字字面量子集如 `0 | 1`、`1 | 2` 及异构联合）
 * 4. `strictEnum(values, options)` / `ns.strictEnum(values, options)`：
 *    - 缺失第 2 参数、或第 2 参数非对象字面量（如变量 `opts` / 函数调用）→ 报 `requireInlineStrictReason`
 *    - 对象字面量未显式声明 `reason` 属性（含 `{}`、`{ ...opts }`）→ 报 `requireInlineStrictReason`
 *    - 显式 `reason` 属性之后存在对象展开（如 `{ reason: 'ok', ...opts }`，可能被运行时覆盖）→ 报 `requireInlineStrictReason`
 *    - 最后一个显式 `reason` 属性值非静态字符串字面量 / 无插值模板字符串（如变量或表达式）→ 报 `requireInlineStrictReason`
 *    - 静态 `reason` 字符串裁剪后为空（`''` / `'   '` / `` ` ` ``）→ 报 `emptyStrictReason`
 *    - 其余（含 `{ ...opts, reason: '明确非空说明' }`）→ 放行
 *
 * 明确不支持：
 * - 跨变量 / 跨函数数据流追踪动态构造的 `reason`（有意要求在调用处内联静态说明，便于静态审计与代码审查）；
 * - 跨函数传参重绑定 `z`（如 `((x) => x.enum(...))(z)`）、动态模块名或非字面量变量索引成员名（`const k = 'enum'; z[k](...)`）；
 * - 成员来自变量或非字面量表达式的 `z.union([...])`（仅拦截全静态字符串 `literal(...)` 枚举替代写法）。
 */

const FAST_PATH_RE =
  /(?:\b(?:enum|nativeEnum|strictEnum|union)\b|['"`](?:enum|nativeEnum|union)['"`])/;

/** @typedef {'namespace' | 'enum' | 'nativeEnum' | 'union' | 'literal'} ZodBindingKind */

const NAMESPACE_MEMBER_NAMES = new Set(['default', 'z', 'zod']);
const HELPER_MEMBER_NAMES = new Set(['enum', 'nativeEnum', 'union', 'literal']);

/**
 * 判断表达式是否为静态字符串（字符串字面量或无插值模板字符串），返回其文本内容；否则返回 `null`。
 *
 * @param {any} node
 * @returns {string | null}
 */
const getStaticStringValue = (node) => {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (expr.type === 'Literal' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) {
    return expr.quasis.map((/** @type {any} */ q) => q.value?.cooked ?? '').join('');
  }
  return null;
};

/**
 * @param {string | null} mod
 * @returns {boolean}
 */
const isZodModuleName = (mod) => mod === 'zod' || (typeof mod === 'string' && mod.startsWith('zod/'));

/**
 * 将 Zod 模块命名空间下的静态属性名映射为对应的绑定类别。
 *
 * @param {string | null} memberName
 * @returns {ZodBindingKind | null}
 */
const getNamespaceMemberBinding = (memberName) => {
  if (!memberName) return null;
  if (NAMESPACE_MEMBER_NAMES.has(memberName)) return 'namespace';
  if (HELPER_MEMBER_NAMES.has(memberName)) {
    return /** @type {ZodBindingKind} */ (memberName);
  }
  return null;
};

/**
 * 提取成员访问属性名（支持非计算点访问 `obj.prop` 与静态字符串计算属性 `obj['prop']`）。
 *
 * @param {any} memberExpr
 * @returns {string | null}
 */
const getStaticMemberPropertyName = (memberExpr) => {
  if (!memberExpr || memberExpr.type !== 'MemberExpression') return null;
  if (!memberExpr.computed && memberExpr.property?.type === 'Identifier') {
    return memberExpr.property.name;
  }
  if (memberExpr.computed) {
    return getStaticStringValue(memberExpr.property);
  }
  return null;
};

/**
 * 提取对象解构属性的静态键名（支持标识符与静态字符串）。
 *
 * @param {any} prop
 * @returns {string | null}
 */
const getStaticObjectKeyName = (prop) => {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key?.type === 'Identifier') {
    return prop.key.name;
  }
  return getStaticStringValue(prop.key);
};

/**
 * 沿 ESLint 词法作用域链解析标识符指向的 `Scope.Variable`（全局未声明标识符返回 `null`）。
 *
 * @param {import('eslint').SourceCode} sourceCode
 * @param {any} identifierNode
 * @returns {import('eslint').Scope.Variable | null}
 */
const resolveLexicalVariable = (sourceCode, identifierNode) => {
  if (!identifierNode || identifierNode.type !== 'Identifier') return null;
  /** @type {import('eslint').Scope.Scope | null} */
  let scope = sourceCode.getScope(identifierNode);
  while (scope) {
    const found = scope.set.get(identifierNode.name);
    if (found) return found;
    scope = scope.upper;
  }
  return null;
};

/**
 * 在解构或标识符绑定模式中定位目标 `Identifier` 节点所对应的 Zod 绑定类别。
 *
 * @param {any} pattern
 * @param {any} targetIdentifier
 * @param {ZodBindingKind} sourceBinding
 * @returns {ZodBindingKind | null}
 */
const resolveBindingInPattern = (pattern, targetIdentifier, sourceBinding) => {
  if (!pattern) return null;
  if (pattern === targetIdentifier) {
    return sourceBinding;
  }
  if (pattern.type === 'AssignmentPattern') {
    return resolveBindingInPattern(pattern.left, targetIdentifier, sourceBinding);
  }
  if (pattern.type === 'ObjectPattern' && sourceBinding === 'namespace') {
    for (const prop of pattern.properties ?? []) {
      if (prop.type !== 'Property') continue;
      const memberBinding = getNamespaceMemberBinding(getStaticObjectKeyName(prop));
      if (!memberBinding) continue;
      const matched = resolveBindingInPattern(prop.value, targetIdentifier, memberBinding);
      if (matched) return matched;
    }
  }
  return null;
};

/**
 * 判断调用目标是否为 `strictEnum(...)` 或 `ns.strictEnum(...)`。
 *
 * @param {any} callee
 * @returns {boolean}
 */
const isStrictEnumCallee = (callee) => {
  if (!callee) return false;
  if (callee.type === 'Identifier' && callee.name === 'strictEnum') {
    return true;
  }
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property?.type === 'Identifier' &&
    callee.property.name === 'strictEnum'
  );
};

/**
 * @param {any} prop
 * @returns {boolean}
 */
const isStaticReasonProperty = (prop) =>
  prop?.type === 'Property' &&
  !prop.computed &&
  ((prop.key?.type === 'Identifier' && prop.key.name === 'reason') ||
    (prop.key?.type === 'Literal' && prop.key.value === 'reason'));

/** @type {import('eslint').Rule.RuleModule} */
export const noRawZodEnumRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '禁止裸写 z.enum() / z.nativeEnum() / 纯字符串 z.union(z.literal)，统一通过 @fastgpt/global/common/zod/enum 显式声明兜底或严格边界'
    },
    schema: [],
    messages: {
      noRawEnum:
        '禁止裸写 {{callee}}()；请改用 @fastgpt/global/common/zod/enum 的 fallbackEnum / fallbackNumericEnum / optionalFallbackEnum / requiredFallbackEnum，或仅在写路径/判别键/协议强校验边界使用 strictEnum(enum, { reason })。',
      noNativeEnum:
        '禁止使用已废弃的 {{callee}}()；请改用 @fastgpt/global/common/zod/enum 中的枚举原语。',
      noStringLiteralUnion:
        '禁止使用纯字符串字面量 {{callee}}([z.literal(...), ...]) 绕过枚举原语；请改用 @fastgpt/global/common/zod/enum 中的 fallbackEnum / optionalFallbackEnum / requiredFallbackEnum 或 strictEnum(values, { reason })。',
      emptyStrictReason:
        'strictEnum() 的 reason 不能为空或纯空白，请说明为何此枚举边界不可静默降级。',
      requireInlineStrictReason:
        'strictEnum() 第 2 参数必须在调用处内联对象字面量并提供非空静态字符串 reason（如 { reason: "写路径强校验" }），不接受变量、展开覆盖或动态表达式。'
    }
  },
  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    if (!FAST_PATH_RE.test(sourceCode.text)) {
      return {};
    }

    /** @type {Map<import('eslint').Scope.Variable, ZodBindingKind | null>} */
    const variableBindingCache = new Map();

    /**
     * 按变量自身定义（`variable.defs`）顺序无关地解析其 Zod 绑定来源，并缓存结果。
     *
     * @param {import('eslint').Scope.Variable} variable
     * @param {Set<import('eslint').Scope.Variable>} visiting
     * @returns {ZodBindingKind | null}
     */
    const resolveVariableBinding = (variable, visiting) => {
      if (variableBindingCache.has(variable)) {
        return variableBindingCache.get(variable) ?? null;
      }
      if (visiting.has(variable)) {
        return null;
      }
      visiting.add(variable);

      /** @type {ZodBindingKind | null} */
      let resolved = null;
      for (const def of variable.defs) {
        if (def.type === 'ImportBinding') {
          const importDecl = def.parent;
          if (!isZodModuleName(getStaticStringValue(importDecl?.source))) continue;
          const spec = def.node;
          if (spec?.type === 'ImportDefaultSpecifier' || spec?.type === 'ImportNamespaceSpecifier') {
            resolved = 'namespace';
            break;
          }
          if (spec?.type === 'ImportSpecifier') {
            const importedName =
              spec.imported?.type === 'Identifier'
                ? spec.imported.name
                : getStaticStringValue(spec.imported);
            const binding = getNamespaceMemberBinding(importedName);
            if (binding) {
              resolved = binding;
              break;
            }
          }
          continue;
        }

        if (def.type === 'Variable' && def.node?.type === 'VariableDeclarator' && def.node.init) {
          const initBinding = resolveExprBinding(def.node.init, visiting);
          if (!initBinding) continue;
          const patternBinding = resolveBindingInPattern(def.node.id, def.name, initBinding);
          if (patternBinding) {
            resolved = patternBinding;
            break;
          }
        }
      }

      visiting.delete(variable);
      variableBindingCache.set(variable, resolved);
      return resolved;
    };

    /**
     * 静态解析表达式对应的 Zod 绑定类别（支持静态导入、`await import('zod')`、`require('zod')`、成员访问与别名传递）。
     *
     * @param {any} node
     * @param {Set<import('eslint').Scope.Variable>} visiting
     * @returns {ZodBindingKind | null}
     */
    const resolveExprBinding = (node, visiting) => {
      const expr = unwrapExpr(node);
      if (!expr) return null;

      if (expr.type === 'AwaitExpression') {
        return resolveExprBinding(expr.argument, visiting);
      }

      if (expr.type === 'ImportExpression') {
        return isZodModuleName(getStaticStringValue(expr.source)) ? 'namespace' : null;
      }

      if (
        expr.type === 'CallExpression' &&
        expr.arguments.length >= 1 &&
        unwrapExpr(expr.callee)?.type === 'Identifier' &&
        unwrapExpr(expr.callee).name === 'require' &&
        isZodModuleName(getStaticStringValue(expr.arguments[0]))
      ) {
        return 'namespace';
      }

      if (expr.type === 'Identifier') {
        const variable = resolveLexicalVariable(sourceCode, expr);
        if (variable) {
          return resolveVariableBinding(variable, visiting);
        }
        // 仅在无词法声明的全局兜底场景按名称识别 `z` / `zod`，局部同名形参或变量已被上方分支拦截。
        return expr.name === 'z' || expr.name === 'zod' ? 'namespace' : null;
      }

      if (expr.type === 'MemberExpression') {
        const objBinding = resolveExprBinding(expr.object, visiting);
        if (objBinding === 'namespace') {
          return getNamespaceMemberBinding(getStaticMemberPropertyName(expr));
        }
      }

      return null;
    };

    /**
     * 判断表达式是否为 `<zod>.literal(<staticString>, ...)` 或直接调用已绑定的 `literal(<staticString>, ...)`。
     * 按首参判断值域，允许传入第 2 参数错误配置（如 `{ error: '...' }`）。
     *
     * @param {any} node
     * @returns {boolean}
     */
    const isStaticStringZodLiteralCall = (node) => {
      const call = unwrapExpr(node);
      if (!call || call.type !== 'CallExpression' || call.arguments.length < 1) {
        return false;
      }
      if (resolveExprBinding(call.callee, new Set()) !== 'literal') {
        return false;
      }
      return getStaticStringValue(call.arguments[0]) !== null;
    };

    /**
     * 判断 `union(...)` 的首参是否为 ≥ 2 个全静态字符串 `literal(...)` 构成的数组字面量。
     *
     * @param {any} callNode
     * @returns {boolean}
     */
    const isPureStringLiteralUnionCall = (callNode) => {
      if (callNode.arguments.length < 1) return false;
      const firstArg = unwrapExpr(callNode.arguments[0]);
      return (
        firstArg?.type === 'ArrayExpression' &&
        firstArg.elements.length >= 2 &&
        firstArg.elements.every(
          (/** @type {any} */ el) =>
            el !== null && el.type !== 'SpreadElement' && isStaticStringZodLiteralCall(el)
        )
      );
    };

    /**
     * 构造人类可读的违规调用名，用于错误提示文案。
     *
     * @param {any} callee
     * @param {ZodBindingKind} kind
     * @returns {string}
     */
    const formatCalleeLabel = (callee, kind) => {
      if (callee?.type === 'Identifier') return callee.name;
      if (callee?.type === 'MemberExpression') {
        const obj = unwrapExpr(callee.object);
        const propName = getStaticMemberPropertyName(callee) ?? kind;
        if (obj?.type === 'Identifier') return `${obj.name}.${propName}`;
        return `zod.${propName}`;
      }
      return kind;
    };

    return {
      CallExpression(node) {
        const callee = unwrapExpr(node.callee);
        const calleeBinding = resolveExprBinding(callee, new Set());

        if (calleeBinding === 'enum') {
          context.report({
            node,
            messageId: 'noRawEnum',
            data: { callee: formatCalleeLabel(callee, 'enum') }
          });
          return;
        }
        if (calleeBinding === 'nativeEnum') {
          context.report({
            node,
            messageId: 'noNativeEnum',
            data: { callee: formatCalleeLabel(callee, 'nativeEnum') }
          });
          return;
        }
        if (calleeBinding === 'union' && isPureStringLiteralUnionCall(node)) {
          context.report({
            node,
            messageId: 'noStringLiteralUnion',
            data: { callee: formatCalleeLabel(callee, 'union') }
          });
          return;
        }

        if (!isStrictEnumCallee(callee)) {
          return;
        }

        const rawOptionsArg = node.arguments[1];
        const optionsArg = unwrapExpr(rawOptionsArg);
        if (!optionsArg || optionsArg.type !== 'ObjectExpression') {
          context.report({ node: rawOptionsArg ?? node, messageId: 'requireInlineStrictReason' });
          return;
        }

        let lastReasonProp = null;
        let hasSpreadAfterReason = false;
        for (const prop of optionsArg.properties) {
          if (prop.type === 'SpreadElement') {
            if (lastReasonProp !== null) {
              hasSpreadAfterReason = true;
            }
          } else if (isStaticReasonProperty(prop)) {
            lastReasonProp = prop;
            hasSpreadAfterReason = false;
          }
        }

        if (!lastReasonProp || hasSpreadAfterReason) {
          context.report({
            node: lastReasonProp ?? optionsArg,
            messageId: 'requireInlineStrictReason'
          });
          return;
        }

        const staticReason = getStaticStringValue(lastReasonProp.value);
        if (staticReason === null) {
          context.report({ node: lastReasonProp, messageId: 'requireInlineStrictReason' });
          return;
        }
        if (staticReason.trim().length === 0) {
          context.report({ node: lastReasonProp, messageId: 'emptyStrictReason' });
        }
      }
    };
  }
};
