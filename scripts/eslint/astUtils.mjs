// @ts-check

/**
 * 剥离 ESTree / TypeScript 透明包装表达式（可选链、类型断言、非空断言、satisfies），
 * 返回底层真实表达式节点，供各 ESLint 规则共享使用。
 *
 * @param {any} node
 * @returns {any}
 */
export const unwrapExpr = (node) => {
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
