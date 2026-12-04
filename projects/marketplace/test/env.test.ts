import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const marketplaceSrcDir = path.resolve(__dirname, '../src');

const resolveWorkspaceImport = (fromFile: string, specifier: string) => {
  let basePath: string;
  if (specifier.startsWith('.')) {
    basePath = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith('@/')) {
    basePath = path.resolve(marketplaceSrcDir, specifier.slice(2));
  } else if (specifier.startsWith('@fastgpt/service/')) {
    basePath = path.resolve(
      repoRoot,
      'packages/service',
      specifier.slice('@fastgpt/service/'.length)
    );
  } else if (specifier.startsWith('@fastgpt/global/')) {
    basePath = path.resolve(
      repoRoot,
      'packages/global',
      specifier.slice('@fastgpt/global/'.length)
    );
  } else if (specifier.startsWith('@fastgpt/web/')) {
    basePath = path.resolve(repoRoot, 'packages/web', specifier.slice('@fastgpt/web/'.length));
  } else if (specifier.startsWith('@fastgpt/next/')) {
    basePath = path.resolve(repoRoot, 'packages/next', specifier.slice('@fastgpt/next/'.length));
  } else if (specifier === '@fastgpt/dal' || specifier.startsWith('@fastgpt/dal/')) {
    return { forbiddenTarget: specifier };
  } else {
    return null;
  }

  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
    path.join(basePath, 'index.js')
  ];
  const resolvedFile = candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });

  return resolvedFile ? { filePath: resolvedFile } : null;
};

const getRuntimeImportSpecifiers = (filePath: string) => {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind
  );
  const specifiers: string[] = [];

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(statement.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      if (statement.isTypeOnly) continue;
      if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length > 0 &&
        statement.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(statement.moduleSpecifier.text);
    }
  }

  return specifiers;
};

const collectSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
};

const importEnv = async () => {
  vi.resetModules();
  return import('../src/env');
};

describe('marketplace env', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, 'false', 'invalid'])('ignores retired SYNC_INDEX=%s', async (value) => {
    vi.stubEnv('SYNC_INDEX', value);
    const { marketplaceEnv } = await importEnv();
    expect('SYNC_INDEX' in marketplaceEnv).toBe(false);
  });

  it.each([undefined, '', '   ', '\t\n'])(
    'leaves AUTH_TOKEN and COMMUNITY_AUTH_TOKEN undefined when unset or whitespace (%j)',
    async (value) => {
      vi.stubEnv('AUTH_TOKEN', value);
      vi.stubEnv('COMMUNITY_AUTH_TOKEN', value);

      const { marketplaceEnv } = await importEnv();

      expect(marketplaceEnv.AUTH_TOKEN).toBeUndefined();
      expect(marketplaceEnv.COMMUNITY_AUTH_TOKEN).toBeUndefined();
    }
  );

  it('parses configured AUTH_TOKEN and COMMUNITY_AUTH_TOKEN', async () => {
    vi.stubEnv('AUTH_TOKEN', 'official-secret-token');
    vi.stubEnv('COMMUNITY_AUTH_TOKEN', 'community-token');

    const { marketplaceEnv } = await importEnv();

    expect(marketplaceEnv.AUTH_TOKEN).toBe('official-secret-token');
    expect(marketplaceEnv.COMMUNITY_AUTH_TOKEN).toBe('community-token');
  });

  // 仅扫描顶层静态 import/export 语句；函数内动态 import（如 instrumentation.ts）由下方真实模块加载用例覆盖。
  it('never statically imports main-app serviceEnv or @fastgpt/dal from marketplace runtime code', () => {
    const violations: string[] = [];
    const forbiddenServiceEnv = path.resolve(repoRoot, 'packages/service/env.ts');

    const inspectFile = (entryFile: string) => {
      const visited = new Set<string>();
      const walk = (currentFile: string, chain: string[]) => {
        if (currentFile === forbiddenServiceEnv) {
          violations.push([...chain, path.relative(repoRoot, currentFile)].join(' -> '));
          return;
        }
        if (visited.has(currentFile)) return;
        visited.add(currentFile);

        const nextChain = [...chain, path.relative(repoRoot, currentFile)];
        for (const specifier of getRuntimeImportSpecifiers(currentFile)) {
          const resolved = resolveWorkspaceImport(currentFile, specifier);
          if (!resolved) continue;
          if ('forbiddenTarget' in resolved) {
            violations.push([...nextChain, resolved.forbiddenTarget].join(' -> '));
            continue;
          }
          walk(resolved.filePath, nextChain);
        }
      };

      walk(entryFile, []);
    };

    for (const file of collectSourceFiles(marketplaceSrcDir)) {
      inspectFile(file);
    }

    expect(violations).toEqual([]);
  });

  it('loads real list/upload routes and shared proxy without main-app secret env vars', async () => {
    vi.stubEnv('FILE_TOKEN_KEY', undefined);
    vi.stubEnv('AES256_SECRET_KEY', undefined);
    vi.stubEnv('INVOKE_TOKEN_SECRET', undefined);
    // 避免导入 @fastgpt/service/common/proxy 时把宿主机可能带认证信息的代理 URL 打印到测试日志。
    vi.stubEnv('HTTP_PROXY', undefined);
    vi.stubEnv('HTTPS_PROXY', undefined);
    vi.stubEnv('NO_PROXY', undefined);
    vi.stubEnv('ALL_PROXY', undefined);
    vi.resetModules();

    const [listRoute, uploadRoute, instrumentation] = await Promise.all([
      import('../src/pages/api/tool/list'),
      import('../src/pages/api/admin/pkg/upload'),
      import('../src/instrumentation')
    ]);
    await import('@fastgpt/service/common/proxy');

    expect(typeof listRoute.default).toBe('function');
    expect(typeof uploadRoute.default).toBe('function');
    expect(typeof instrumentation.register).toBe('function');
  });
});
