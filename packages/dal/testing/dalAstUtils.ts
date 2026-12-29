import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** 动态发现 `db/repos/` 下所有仓储域目录（含嵌套子仓储），跳过 `_catalog`/`_shared`/`mongo`/`oceanbase`。 */
export const discoverDalRepoDomains = (reposRoot: string, prefix = ''): string[] => {
  const domains: string[] = [];
  if (!fs.existsSync(reposRoot)) {
    return domains;
  }
  for (const entry of fs.readdirSync(reposRoot, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === '_catalog' ||
      entry.name === '_shared' ||
      entry.name === 'mongo' ||
      entry.name === 'oceanbase'
    ) {
      continue;
    }
    const domain = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    const fullDir = path.join(reposRoot, entry.name);
    if (fs.existsSync(path.join(fullDir, 'repo.ts'))) {
      domains.push(domain);
    }
    domains.push(...discoverDalRepoDomains(fullDir, domain));
  }
  return domains.sort();
};

export const parseTsSourceFile = (filePath: string): ts.SourceFile =>
  ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

export const unwrapTypeAssertions = (
  expr: ts.Expression | undefined
): ts.Expression | undefined => {
  let current = expr;
  while (current !== undefined) {
    if (
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
};

export const extractStaticStringLiteral = (expr: ts.Expression | undefined): string | undefined => {
  const unwrapped = unwrapTypeAssertions(expr);
  if (unwrapped === undefined) {
    return undefined;
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
};

export const getPropertyNameText = (name: ts.PropertyName | undefined): string | undefined => {
  if (name === undefined) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
};
