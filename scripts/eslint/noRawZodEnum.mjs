// @ts-check

/**
 * ESLint 规则：禁止业务源码裸写 `z.enum()` / `z.nativeEnum()`，
 * 强制统一使用 `@fastgpt/global/common/zod/enum` 中的语义化枚举原语，
 * 并校验 `strictEnum` 在调用处内联提供非空静态字符串 `reason`。
 *
 * 完整判定表：
 * 1. `z.enum(...)` / `zod.enum(...)` → 报 `noRawEnum`
 * 2. `z.nativeEnum(...)` / `zod.nativeEnum(...)` → 报 `noNativeEnum`
 * 3. `strictEnum(values, options)` / `ns.strictEnum(values, options)`：
 *    - 缺失第 2 参数、或第 2 参数非对象字面量（如变量 `opts` / 函数调用）→ 报 `requireInlineStrictReason`
 *    - 对象字面量未显式声明 `reason` 属性（含 `{}`、`{ ...opts }`）→ 报 `requireInlineStrictReason`
 *    - 显式 `reason` 属性之后存在对象展开（如 `{ reason: 'ok', ...opts }`，可能被运行时覆盖）→ 报 `requireInlineStrictReason`
 *    - 最后一个显式 `reason` 属性值非静态字符串字面量 / 无插值模板字符串（如变量或表达式）→ 报 `requireInlineStrictReason`
 *    - 静态 `reason` 字符串裁剪后为空（`''` / `'   '` / `` ` ` ``）→ 报 `emptyStrictReason`
 *    - 其余（含 `{ ...opts, reason: '明确非空说明' }`）→ 放行
 *
 * 明确不支持：跨变量 / 跨函数数据流追踪动态构造的 `reason`（有意要求在调用处内联静态说明，便于静态审计与代码审查）。
 */

const FAST_PATH_RE = /(?:\.(?:enum|nativeEnum)\s*\(|\bstrictEnum\s*\()/;

/**
 * 剥离括号/TS 包装表达式，保留底层真实表达式节点。
 *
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
 * @param {any} node
 * @returns {boolean}
 */
const isZodObjectIdentifier = (node) =>
  node?.type === 'Identifier' && (node.name === 'z' || node.name === 'zod');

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
        '禁止裸写 z.enum() / z.nativeEnum()，统一通过 @fastgpt/global/common/zod/enum 显式声明兜底或严格边界'
    },
    schema: [],
    messages: {
      noRawEnum:
        '禁止裸写 {{callee}}()；请改用 @fastgpt/global/common/zod/enum 的 fallbackEnum / fallbackNumericEnum / optionalFallbackEnum / requiredFallbackEnum，或仅在写路径/判别键/协议强校验边界使用 strictEnum(enum, { reason })。',
      noNativeEnum:
        '禁止使用已废弃的 {{callee}}()；请改用 @fastgpt/global/common/zod/enum 中的枚举原语。',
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

    return {
      CallExpression(node) {
        const callee = unwrapExpr(node.callee);

        if (
          callee?.type === 'MemberExpression' &&
          !callee.computed &&
          isZodObjectIdentifier(unwrapExpr(callee.object)) &&
          callee.property?.type === 'Identifier'
        ) {
          const objectName = unwrapExpr(callee.object).name;
          if (callee.property.name === 'enum') {
            context.report({
              node,
              messageId: 'noRawEnum',
              data: { callee: `${objectName}.enum` }
            });
            return;
          }
          if (callee.property.name === 'nativeEnum') {
            context.report({
              node,
              messageId: 'noNativeEnum',
              data: { callee: `${objectName}.nativeEnum` }
            });
            return;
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
