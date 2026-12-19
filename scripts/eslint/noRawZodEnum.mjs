// @ts-check

import { unwrapExpr } from './astUtils.mjs';

/**
 * ESLint 规则：禁止业务源码裸写 `z.enum()` / `z.nativeEnum()` / 纯字符串字面量 `z.union([z.literal(...), ...])`，
 * 强制统一使用 `@fastgpt/global/common/zod/enum` 中的语义化枚举原语，
 * 并校验 `strictEnum` 在调用处内联提供非空静态字符串 `reason`。
 *
 * 完整判定表（全部导入/解构/别名按词法作用域 `Scope.Variable` 精确绑定，局部同名形参/函数遮蔽不误报）：
 * 1. `z.enum(...)` / `zod.enum(...)` / 经 `import ... from 'zod'` 绑定的命名空间别名（含 `z['enum'](...)`、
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
 * - 跨函数传参重绑定 `z`（如 `((x) => x.enum(...))(z)`）或通过非字面量变量索引成员名（`const k = 'enum'; z[k](...)`）；
 * - 成员来自变量或非字面量表达式的 `z.union([...])`（仅拦截全静态字符串 `literal(...)` 枚举替代写法）。
 */

const FAST_PATH_RE =
  /(?:\b(?:enum|nativeEnum|strictEnum|union)\b|['"`](?:enum|nativeEnum|union)['"`])/;

const TRACKED_ZOD_HELPER_NAMES = new Set(['enum', 'nativeEnum', 'union', 'literal']);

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
 * @param {import('eslint').Rule.RuleContext} context
 * @param {any} identifierNode
 * @returns {import('eslint').Scope.Variable | null}
 */
const resolveLexicalVariable = (context, identifierNode) => {
  if (!identifierNode || identifierNode.type !== 'Identifier') return null;
  const sourceCode = context.sourceCode ?? context.getSourceCode();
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

    /** @type {Set<import('eslint').Scope.Variable>} */
    const zodNamespaceVars = new Set();
    /** @type {Map<import('eslint').Scope.Variable, 'enum' | 'nativeEnum' | 'union' | 'literal'>} */
    const zodHelperVars = new Map();

    /**
     * 判断标识符是否绑定到 Zod 命名空间（或在无声明的全局兜底场景下名为 `z` / `zod`）。
     *
     * @param {any} node
     * @returns {boolean}
     */
    const isZodNamespaceIdentifier = (node) => {
      if (!node || node.type !== 'Identifier') return false;
      const variable = resolveLexicalVariable(context, node);
      if (variable) {
        return zodNamespaceVars.has(variable);
      }
      return node.name === 'z' || node.name === 'zod';
    };

    /**
     * 解析直接调用的 Zod 辅助函数（经命名导入或解构绑定到当前词法作用域）。
     *
     * @param {any} node
     * @returns {'enum' | 'nativeEnum' | 'union' | 'literal' | null}
     */
    const getBoundZodHelperKind = (node) => {
      if (!node || node.type !== 'Identifier') return null;
      const variable = resolveLexicalVariable(context, node);
      if (!variable) return null;
      return zodHelperVars.get(variable) ?? null;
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
      const callee = unwrapExpr(call.callee);
      const isBoundLiteral =
        (callee?.type === 'Identifier' && getBoundZodHelperKind(callee) === 'literal') ||
        (callee?.type === 'MemberExpression' &&
          isZodNamespaceIdentifier(unwrapExpr(callee.object)) &&
          getStaticMemberPropertyName(callee) === 'literal');
      if (!isBoundLiteral) {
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

    return {
      ImportDeclaration(node) {
        const mod = node.source?.value;
        if (typeof mod !== 'string' || (mod !== 'zod' && !mod.startsWith('zod/'))) {
          return;
        }
        for (const spec of node.specifiers ?? []) {
          const declared = sourceCode.getDeclaredVariables(spec);
          if (declared.length === 0) continue;
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
            for (const variable of declared) {
              zodNamespaceVars.add(variable);
            }
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported?.type === 'Identifier'
                ? spec.imported.name
                : spec.imported?.type === 'Literal' && typeof spec.imported.value === 'string'
                  ? spec.imported.value
                  : null;
            if (!importedName) continue;
            if (importedName === 'z' || importedName === 'zod') {
              for (const variable of declared) {
                zodNamespaceVars.add(variable);
              }
            } else if (TRACKED_ZOD_HELPER_NAMES.has(importedName)) {
              const kind = /** @type {'enum' | 'nativeEnum' | 'union' | 'literal'} */ (
                importedName
              );
              for (const variable of declared) {
                zodHelperVars.set(variable, kind);
              }
            }
          }
        }
      },

      VariableDeclarator(node) {
        const init = unwrapExpr(node.init);
        if (!init || init.type !== 'Identifier') return;

        const declaredVars = sourceCode.getDeclaredVariables(node);
        if (declaredVars.length === 0) return;

        if (isZodNamespaceIdentifier(init)) {
          if (node.id?.type === 'Identifier') {
            for (const variable of declaredVars) {
              zodNamespaceVars.add(variable);
            }
            return;
          }
          if (node.id?.type === 'ObjectPattern') {
            const varByName = new Map(declaredVars.map((v) => [v.name, v]));
            for (const prop of node.id.properties ?? []) {
              if (prop.type !== 'Property') continue;
              const keyName = getStaticObjectKeyName(prop);
              if (!keyName || !TRACKED_ZOD_HELPER_NAMES.has(keyName)) continue;
              const target =
                prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
              if (target?.type !== 'Identifier') continue;
              const targetVar = varByName.get(target.name);
              if (targetVar) {
                zodHelperVars.set(
                  targetVar,
                  /** @type {'enum' | 'nativeEnum' | 'union' | 'literal'} */ (keyName)
                );
              }
            }
          }
          return;
        }

        const helperKind = getBoundZodHelperKind(init);
        if (helperKind && node.id?.type === 'Identifier') {
          for (const variable of declaredVars) {
            zodHelperVars.set(variable, helperKind);
          }
        }
      },

      CallExpression(node) {
        const callee = unwrapExpr(node.callee);

        if (callee?.type === 'Identifier') {
          const helperKind = getBoundZodHelperKind(callee);
          if (helperKind === 'enum') {
            context.report({ node, messageId: 'noRawEnum', data: { callee: callee.name } });
            return;
          }
          if (helperKind === 'nativeEnum') {
            context.report({ node, messageId: 'noNativeEnum', data: { callee: callee.name } });
            return;
          }
          if (helperKind === 'union' && isPureStringLiteralUnionCall(node)) {
            context.report({
              node,
              messageId: 'noStringLiteralUnion',
              data: { callee: callee.name }
            });
            return;
          }
        }

        if (callee?.type === 'MemberExpression') {
          const obj = unwrapExpr(callee.object);
          if (isZodNamespaceIdentifier(obj)) {
            const propName = getStaticMemberPropertyName(callee);
            if (propName === 'enum') {
              context.report({
                node,
                messageId: 'noRawEnum',
                data: { callee: `${obj.name}.enum` }
              });
              return;
            }
            if (propName === 'nativeEnum') {
              context.report({
                node,
                messageId: 'noNativeEnum',
                data: { callee: `${obj.name}.nativeEnum` }
              });
              return;
            }
            if (propName === 'union' && isPureStringLiteralUnionCall(node)) {
              context.report({
                node,
                messageId: 'noStringLiteralUnion',
                data: { callee: `${obj.name}.union` }
              });
              return;
            }
          }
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
