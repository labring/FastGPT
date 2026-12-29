#!/usr/bin/env node
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const PRO_MIGRATION_REGISTRY_PATH = path.join(
  REPO_ROOT,
  'pro/admin/src/dal/db/oceanbase/migrations/registry.ts'
);

const PRO_MIGRATION_REGISTRY_URL = pathToFileURL(PRO_MIGRATION_REGISTRY_PATH).href;

// Node 原生执行仓库 TypeScript 源码时补齐无后缀相对导入（如 `./types` -> `./types.ts`）与 `@fastgpt/global/*` 路径。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      let basePath;
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.startsWith('file://')
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        basePath = path.resolve(parentDir, specifier);
      } else if (specifier.startsWith('@fastgpt/global/')) {
        basePath = path.join(
          REPO_ROOT,
          'packages/global',
          specifier.slice('@fastgpt/global/'.length)
        );
      }

      if (basePath !== undefined) {
        for (const candidate of [`${basePath}.ts`, path.join(basePath, 'index.ts')]) {
          if (fs.existsSync(candidate)) {
            return {
              url: pathToFileURL(candidate).href,
              shortCircuit: true
            };
          }
        }
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    // pro/admin/package.json 未声明 "type": "module"，显式指定 module-typescript 避免 CLI stderr 输出 MODULE_TYPELESS_PACKAGE_JSON 告警。
    if (url === PRO_MIGRATION_REGISTRY_URL) {
      return {
        format: 'module-typescript',
        source: fs.readFileSync(PRO_MIGRATION_REGISTRY_PATH, 'utf8'),
        shortCircuit: true
      };
    }
    return nextLoad(url, context);
  }
});

const { runOceanBaseMigrationInspectCli } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/inspectCli.ts')).href
);
const { coreOceanBaseDdlMigrations } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/registry.ts')).href
);

const PRO_DAL_REPOS_PATH = path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos');

const exitCode = await runOceanBaseMigrationInspectCli({
  argv: process.argv.slice(2),
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  loadScopeMigrations: async (scope) => {
    if (scope === 'core') {
      return coreOceanBaseDdlMigrations;
    }
    if (!fs.existsSync(PRO_MIGRATION_REGISTRY_PATH)) {
      return undefined;
    }
    const proMod = await import(pathToFileURL(PRO_MIGRATION_REGISTRY_PATH).href);
    return proMod.proOceanBaseDdlMigrations;
  },
  inspectGaps: async ({ scopes, requestedScope }) => {
    if (requestedScope === 'pro' && !fs.existsSync(PRO_DAL_REPOS_PATH)) {
      return undefined;
    }
    const { inspectWorkspaceOceanBaseGaps, formatOceanBaseGapReport } = await import(
      pathToFileURL(path.join(REPO_ROOT, 'packages/dal/testing/oceanbaseGaps.ts')).href
    );
    const report = inspectWorkspaceOceanBaseGaps({ repoRoot: REPO_ROOT, scopes });
    return {
      report,
      formattedText: formatOceanBaseGapReport(report)
    };
  }
});

process.exitCode = exitCode;
