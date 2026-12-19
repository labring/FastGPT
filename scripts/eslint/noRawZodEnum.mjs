// @ts-check

import { unwrapExpr } from './astUtils.mjs';

/**
 * ESLint 规则：禁止业务源码裸写 `z.enum()` / `z.nativeEnum()` / 纯字符串字面量 `z.union([z.literal(...), ...])`，
 * 强制统一使用 `@fastgpt/global/common/zod/enum` 中的语义化枚举原语，
 * 并校验 `strictEnum` 在调用处内联提供非空静态字符串 `reason`。
 *
 * 完整判定表：
 * 1. `z.enum(...)` / `zod.enum(...)` / 经 `import ... from 'zod'` 绑定的命名空间别名（含 `z['enum'](...)`、
 *    `import { enum as zEnum } from 'zod'` 及 `const { enum: zEnum } = z`）→ 报 `noRawEnum`
 * 2. 上述等价形式的 `nativeEnum` 调用 → 报 `noNativeEnum`
 * 3. `z.union([z.literal('a'), z.literal('b'), ...])`（≥ 2 个成员且全部为静态字符串字面量 `z.literal(...)`）→
 *    报 `noStringLiteralUnion`（保留数字字面量子集如 `0 | 1`、`1 | 2` 及异构联合）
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
 * - 成员来自变量或非字面量表达式的 `z.union([...])`（仅拦截全静态字符串 `z.literal(...)` 枚举替代写法）。
 */

const FAST_PATH_RE =
  /(?:\b(?:enum|nativeEnum|strictEnum)\b|\.\s*union\s*\(|\[['"`](?:enum|nativeEnum|union)['"`]\])/;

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

/**
 * 判断表达式是否为 `<zod>.literal(<staticString>)`。
 *
 * @param {any} node
 * @param {Set<string>} zodNamespaces
 * @returns {boolean}
 */
const isStaticStringZodLiteralCall = (node, zodNamespaces) => {
  const call = unwrapExpr(node);
  if (!call || call.type !== 'CallExpression' || call.arguments.length !== 1) {
    return false;
  }
  const callee = unwrapExpr(call.callee);
  if (callee?.type !== 'MemberExpression') return false;
  const obj = unwrapExpr(callee.object);
  if (obj?.type !== 'Identifier' || !zodNamespaces.has(obj.name)) {
    return false;
  }
  if (getStaticMemberPropertyName(callee) !== 'literal') {
    return false;
  }
  return getStaticStringValue(call.arguments[0]) !== null;
};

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
    const sourceText = context.sourceCode?.text ?? context.getSourceCode().text;
    if (!FAST_PATH_RE.test(sourceText)) {
      return {};
    }

    /** @type {Set<string>} */
    const zodNamespaces = new Set(['z', 'zod']);
    /** @type {Map<string, 'enum' | 'nativeEnum'>} */
    const directZodEnumCallers = new Map();

    return {
      ImportDeclaration(node) {
        const mod = node.source?.value;
        if (typeof mod !== 'string' || (mod !== 'zod' && !mod.startsWith('zod/'))) {
          return;
        }
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
            if (spec.local?.name) {
              zodNamespaces.add(spec.local.name);
            }
          } else if (spec.type === 'ImportSpecifier') {
            const importedName =
              spec.imported?.type === 'Identifier'
                ? spec.imported.name
                : spec.imported?.type === 'Literal' && typeof spec.imported.value === 'string'
                  ? spec.imported.value
                  : null;
            const localName = spec.local?.name;
            if (!importedName || !localName) continue;
            if (importedName === 'z' || importedName === 'zod') {
              zodNamespaces.add(localName);
            } else if (importedName === 'enum' || importedName === 'nativeEnum') {
              directZodEnumCallers.set(localName, importedName);
            }
          }
        }
      },

      VariableDeclarator(node) {
        const init = unwrapExpr(node.init);
        if (init?.type !== 'Identifier' || !zodNamespaces.has(init.name)) {
          return;
        }
        if (node.id?.type === 'Identifier') {
          zodNamespaces.add(node.id.name);
          return;
        }
        if (node.id?.type === 'ObjectPattern') {
          for (const prop of node.id.properties ?? []) {
            if (prop.type !== 'Property') continue;
            const keyName = getStaticObjectKeyName(prop);
            if (
              (keyName === 'enum' || keyName === 'nativeEnum') &&
              prop.value?.type === 'Identifier'
            ) {
              directZodEnumCallers.set(prop.value.name, keyName);
            }
          }
        }
      },

      CallExpression(node) {
        const callee = unwrapExpr(node.callee);

        if (callee?.type === 'Identifier' && directZodEnumCallers.has(callee.name)) {
          const kind = directZodEnumCallers.get(callee.name);
          context.report({
            node,
            messageId: kind === 'nativeEnum' ? 'noNativeEnum' : 'noRawEnum',
            data: { callee: callee.name }
          });
          return;
        }

        if (callee?.type === 'MemberExpression') {
          const obj = unwrapExpr(callee.object);
          if (obj?.type === 'Identifier' && zodNamespaces.has(obj.name)) {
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
            if (propName === 'union' && node.arguments.length >= 1) {
              const firstArg = unwrapExpr(node.arguments[0]);
              if (
                firstArg?.type === 'ArrayExpression' &&
                firstArg.elements.length >= 2 &&
                firstArg.elements.every(
                  (/** @type {any} */ el) =>
                    el !== null &&
                    el.type !== 'SpreadElement' &&
                    isStaticStringZodLiteralCall(el, zodNamespaces)
                )
              ) {
                context.report({
                  node,
                  messageId: 'noStringLiteralUnion',
                  data: { callee: `${obj.name}.union` }
                });
                return;
              }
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
