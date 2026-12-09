// @ts-check

/**
 * ESLint 规则：禁止业务源码裸写 `z.enum()` / `z.nativeEnum()`，
 * 强制统一使用 `@fastgpt/global/common/zod/enum` 中的语义化枚举原语，
 * 并要求 `strictEnum` 显式提供非空 `reason`。
 */

const FAST_PATH_RE = /(?:\.(?:enum|nativeEnum)\s*\(|\bstrictEnum\s*\()/;

/**
 * @param {any} node
 * @returns {boolean}
 */
const isZodObjectIdentifier = (node) =>
  node?.type === 'Identifier' && (node.name === 'z' || node.name === 'zod');

/**
 * @param {any} node
 * @returns {boolean}
 */
const isBlankStringNode = (node) => {
  if (!node) return true;
  if (node.type === 'Literal') {
    return typeof node.value !== 'string' || node.value.trim().length === 0;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const raw = node.quasis.map((/** @type {any} */ q) => q.value?.cooked ?? '').join('');
    return raw.trim().length === 0;
  }
  return false;
};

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
      emptyStrictReason: 'strictEnum() 必须传入非空 { reason } 说明为何此枚举边界不可静默降级。'
    }
  },
  create(context) {
    const sourceText = context.sourceCode?.text ?? context.getSourceCode().text;
    if (!FAST_PATH_RE.test(sourceText)) {
      return {};
    }

    return {
      CallExpression(node) {
        const { callee } = node;

        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          isZodObjectIdentifier(callee.object) &&
          callee.property.type === 'Identifier'
        ) {
          if (callee.property.name === 'enum') {
            context.report({
              node,
              messageId: 'noRawEnum',
              data: { callee: `${callee.object.name}.enum` }
            });
            return;
          }
          if (callee.property.name === 'nativeEnum') {
            context.report({
              node,
              messageId: 'noNativeEnum',
              data: { callee: `${callee.object.name}.nativeEnum` }
            });
            return;
          }
        }

        if (callee.type === 'Identifier' && callee.name === 'strictEnum') {
          const optionsArg = node.arguments[1];
          if (!optionsArg) {
            context.report({ node, messageId: 'emptyStrictReason' });
            return;
          }
          if (optionsArg.type === 'ObjectExpression') {
            const reasonProp = optionsArg.properties.find(
              (prop) =>
                prop.type === 'Property' &&
                !prop.computed &&
                ((prop.key.type === 'Identifier' && prop.key.name === 'reason') ||
                  (prop.key.type === 'Literal' && prop.key.value === 'reason'))
            );
            if (!reasonProp || isBlankStringNode(reasonProp.value)) {
              context.report({ node: reasonProp ?? optionsArg, messageId: 'emptyStrictReason' });
            }
          }
        }
      }
    };
  }
};
