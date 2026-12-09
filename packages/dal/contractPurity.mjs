// @ts-check

import {
  DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES,
  extractStaticModuleSpecifierNodes
} from './privateBoundary.mjs';

const FORBIDDEN_CONTRACT_IMPORT_PATTERNS = [
  /(?:^|\/)(?:mongo|oceanbase)(?:\/|$)/,
  /^@fastgpt\/service(?:\/|$)/,
  /^@fastgpt-sdk\/otel(?:\/|$)/
];

const FORBIDDEN_DRIVER_IDENTIFIERS = new Set([
  'ObjectId',
  'ClientSession',
  'FilterQuery',
  'UpdateQuery',
  'ProjectionType',
  'AnyBulkWriteOperation'
]);

const FORBIDDEN_MONGO_OPERATORS = new Set([
  '$set',
  '$unset',
  '$inc',
  '$max',
  '$min',
  '$in',
  '$nin',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$or',
  '$and',
  '$exists',
  '$regex',
  '$elemMatch',
  '$push',
  '$pull',
  '$addToSet',
  '$setOnInsert',
  '$bit',
  '$bitsAllClear',
  '$literal',
  '$expr',
  '$type'
]);

/** @param {string} specifier */
const isForbiddenDriverImport = (specifier) =>
  DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`)
  );

/**
 * @param {import('typescript').SourceFile} sourceFile
 * @param {import('typescript').Node} node
 */
const nodeToLoc = (sourceFile, node) => {
  const startPos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    start: { line: startPos.line + 1, column: startPos.character },
    end: { line: endPos.line + 1, column: endPos.character }
  };
};

/**
 * 单一事实源的 DAL 契约层（`repo.type.ts` / `_shared/*.ts`）纯净度 AST 扫描器：
 * 驱动根 ESLint 规则 `fastgpt/dal-contract-purity`（同时覆盖主仓与 Pro），
 * 拦截驱动包导入（含 `pg` 与动态 `import()`/`require`/`import = require`）、驱动标识符
 * 以及 Mongo `$` 操作符字面量/属性名（`z.coerce.date()` 由共享 `no-restricted-syntax` 统一拦截）。
 *
 * @param {{ filePath: string; content: string; ts: typeof import('typescript') }} params
 * @returns {Array<{
 *   message: string;
 *   loc: { start: { line: number; column: number }; end: { line: number; column: number } };
 * }>}
 */
export const findDalContractPurityViolationsInSource = ({ filePath, content, ts }) => {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );
  /** @type {Array<{ message: string; loc: { start: { line: number; column: number }; end: { line: number; column: number } } }>} */
  const violations = [];

  for (const literalNode of extractStaticModuleSpecifierNodes({ sourceFile, ts })) {
    const specifier = literalNode.text;
    if (
      isForbiddenDriverImport(specifier) ||
      FORBIDDEN_CONTRACT_IMPORT_PATTERNS.some((pattern) => pattern.test(specifier))
    ) {
      violations.push({
        message: `DAL 契约文件禁止导入底层驱动、方言实现或上层模块 "${specifier}"。`,
        loc: nodeToLoc(sourceFile, literalNode)
      });
    }
  }

  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_DRIVER_IDENTIFIERS.has(node.text)) {
      violations.push({
        message: `DAL 契约文件禁止泄露数据库驱动类型或标识符 "${node.text}"。`,
        loc: nodeToLoc(sourceFile, node)
      });
    }

    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      FORBIDDEN_MONGO_OPERATORS.has(node.text)
    ) {
      violations.push({
        message: `DAL 契约文件禁止出现 MongoDB 操作符字面量 "${node.text}"。`,
        loc: nodeToLoc(sourceFile, node)
      });
    }

    if (ts.isPropertyName(node) && ts.isIdentifier(node) && FORBIDDEN_MONGO_OPERATORS.has(node.text)) {
      violations.push({
        message: `DAL 契约文件禁止出现 MongoDB 操作符属性名 "${node.text}"。`,
        loc: nodeToLoc(sourceFile, node)
      });
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
};
