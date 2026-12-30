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

/**
 * 静态解析仓储 `repo.ts` 中 `defineRepoToken` / `defineProRepoToken` 声明的契约接口名与
 * OceanBase provider 挂载状态（单一事实源，供 CI 结构守卫与离线 `--gaps` 扫描共用）。
 */
export const extractTokenMetadata = (
  repoFilePath: string
): { interfaceNames: string[]; hasOceanBaseProvider: boolean; unsupportedToken: boolean } => {
  if (!fs.existsSync(repoFilePath)) {
    return { interfaceNames: [], hasOceanBaseProvider: false, unsupportedToken: true };
  }
  const sf = parseTsSourceFile(repoFilePath);
  const interfaceNames: string[] = [];
  let hasOceanBaseProvider = false;
  let unsupportedToken = false;

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'defineRepoToken' || node.expression.text === 'defineProRepoToken')
    ) {
      const typeArg = node.typeArguments?.[0];
      if (
        typeArg !== undefined &&
        ts.isTypeReferenceNode(typeArg) &&
        ts.isIdentifier(typeArg.typeName)
      ) {
        if (!interfaceNames.includes(typeArg.typeName.text)) {
          interfaceNames.push(typeArg.typeName.text);
        }
      } else {
        unsupportedToken = true;
      }
      const providersArg =
        node.arguments.length >= 2 ? unwrapTypeAssertions(node.arguments[1]) : undefined;
      if (providersArg !== undefined && ts.isObjectLiteralExpression(providersArg)) {
        for (const prop of providersArg.properties) {
          if (ts.isSpreadAssignment(prop) || getPropertyNameText(prop.name) === undefined) {
            unsupportedToken = true;
            continue;
          }
          if (getPropertyNameText(prop.name) !== 'oceanbase') {
            continue;
          }
          if (ts.isMethodDeclaration(prop) || ts.isShorthandPropertyAssignment(prop)) {
            hasOceanBaseProvider = true;
          } else if (ts.isPropertyAssignment(prop)) {
            const init = unwrapTypeAssertions(prop.initializer);
            if (init !== undefined && !(ts.isIdentifier(init) && init.text === 'undefined')) {
              hasOceanBaseProvider = true;
            }
          }
        }
      } else {
        unsupportedToken = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { interfaceNames, hasOceanBaseProvider, unsupportedToken };
};
