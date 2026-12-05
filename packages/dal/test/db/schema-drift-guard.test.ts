import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import type { MongoCollectionDefinition } from '@fastgpt/dal/db/mongo/collection';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMongoTestHarness, createOceanBaseTestHarness } from '@fastgpt/dal/db/testing';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const DAL_REPOS_ROOT = path.join(REPO_ROOT, 'packages/dal/db/repos');

/**
 * 严格冻结的过渡期窄视图部分仓储白名单（禁止新增，只能随完整集合迁移逐个缩减）。
 * 新集合必须以完整域仓储形式接入 `coreMongoCollections`；只读跨集合聚合必须进入 CQRS 只读视图白名单。
 */
const FROZEN_TRANSITIONAL_PARTIAL_REPOS = new Set([
  'dataset',
  'datasetCollection',
  'memberGroup',
  'org',
  'teamMember',
  'user'
]);

/** 独立跨集合只读 CQRS 视图仓储白名单（不拥有物理集合写契约与索引定义）。 */
const CQRS_READ_VIEW_REPOS = new Set(['datasetTrainingError']);

const discoverDalRepoDirs = (rootDir: string, prefix = ''): string[] => {
  const dirs: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return dirs;
  }
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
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
    const fullDir = path.join(rootDir, entry.name);
    if (fs.existsSync(path.join(fullDir, 'repo.ts'))) {
      dirs.push(domain);
    }
    dirs.push(...discoverDalRepoDirs(fullDir, domain));
  }
  return dirs.sort();
};

const collectTsFilesInDir = (rootDir: string): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
};

const collectSchemaFiles = (rootDir: string): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'test' ||
        entry.name === 'dist' ||
        entry.name === '.git'
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (
        entry.isFile() &&
        /(?:schema|Schema)[A-Za-z0-9_]*\.ts$|^ttl\.ts$/.test(entry.name)
      ) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
};

describe('CI schema & index guardrails', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('syncs coreMongoCollections (and proMongoCollections when present) additively with zero missing indexes or drift', async () => {
    const proRegistryPath = path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/registry.ts');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';
    if (requirePro) {
      expect(
        fs.existsSync(proRegistryPath),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proRegistryPath}`
      ).toBe(true);
    }

    let proCollections: readonly MongoCollectionDefinition<unknown>[] = [];
    if (fs.existsSync(proRegistryPath)) {
      const proRegistry = (await import(pathToFileURL(proRegistryPath).href)) as {
        proMongoCollections?: readonly MongoCollectionDefinition<unknown>[];
      };
      expect(Array.isArray(proRegistry.proMongoCollections)).toBe(true);
      proCollections = proRegistry.proMongoCollections ?? [];
    }

    const allCollections = [...coreMongoCollections, ...proCollections];
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: allCollections
      });
      expect(syncReport.errors).toEqual([]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: allCollections
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('executes coreOceanBaseDdls idempotently against real OceanBase/SeekDB when FASTGPT_TEST_OCEANBASE_URI is provided', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
    const required = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

    if (required) {
      expect(
        obUri.length > 0,
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI'
      ).toBe(true);
    }

    if (obUri.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [],
      ddls: coreOceanBaseDdls
    });
    await harness.close();
  });

  it('enforces zero deprecated: true index tombstones across production Mongo schemas (and Pro when required)', () => {
    const scanRoots = [
      path.join(REPO_ROOT, 'packages/dal/db/repos'),
      path.join(REPO_ROOT, 'packages/service')
    ];

    const proAdminSrc = path.join(REPO_ROOT, 'pro/admin/src');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';
    if (requirePro) {
      expect(
        fs.existsSync(proAdminSrc),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proAdminSrc}`
      ).toBe(true);
    }
    if (fs.existsSync(proAdminSrc)) {
      scanRoots.push(proAdminSrc);
    }

    const offenders: string[] = [];
    for (const root of scanRoots) {
      for (const file of collectSchemaFiles(root)) {
        const content = fs.readFileSync(file, 'utf8');
        if (/\bdeprecated\s*:\s*true\b/.test(content)) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it('enforces whole-repo registration, frozen partial-repo allowlist, and OceanBase DDL completeness', () => {
    const repoDomains = discoverDalRepoDirs(DAL_REPOS_ROOT);
    const registrySource = fs.readFileSync(path.join(DAL_REPOS_ROOT, 'registry.ts'), 'utf8');

    const fullMongoDomains: string[] = [];
    const oceanBaseDdlDomains: string[] = [];

    for (const domain of repoDomains) {
      const mongoSchemaPath = path.join(DAL_REPOS_ROOT, domain, 'mongo/schema.ts');
      if (fs.existsSync(mongoSchemaPath)) {
        const schemaSource = fs.readFileSync(mongoSchemaPath, 'utf8');
        const isFrozenPartial = FROZEN_TRANSITIONAL_PARTIAL_REPOS.has(domain);
        const isCqrsReadView = CQRS_READ_VIEW_REPOS.has(domain);

        if (isFrozenPartial || isCqrsReadView) {
          // 过渡期窄视图与只读视图禁止抢占物理模型名、禁止声明索引、禁止破坏存量未声明字段
          expect(
            schemaSource,
            `${domain}/mongo/schema.ts must declare isolated dal_* modelName`
          ).toMatch(/modelName\s*:\s*['"]dal_/);
          expect(
            schemaSource,
            `${domain}/mongo/schema.ts must not own physical indexes`
          ).not.toMatch(/\bindexes\s*:/);
          expect(schemaSource, `${domain}/mongo/schema.ts must keep strict: false`).toMatch(
            /\bstrict\s*:\s*false\b/
          );
          expect(
            registrySource,
            `${domain} partial/read-view schema must not be registered into coreMongoCollections`
          ).not.toContain(`./${domain}/mongo/schema`);
        } else {
          fullMongoDomains.push(domain);
          expect(
            registrySource,
            `Full repo "${domain}" mongo/schema.ts must be registered in packages/dal/db/repos/registry.ts (new partial narrow-view repos are frozen)`
          ).toContain(`./${domain}/mongo/schema`);
        }
      }

      const oceanBaseTablePath = path.join(DAL_REPOS_ROOT, domain, 'oceanbase/table.ts');
      if (fs.existsSync(oceanBaseTablePath)) {
        oceanBaseDdlDomains.push(domain);
        expect(
          registrySource,
          `Repo "${domain}" oceanbase/table.ts DDL must be registered in packages/dal/db/repos/registry.ts`
        ).toContain(`./${domain}/oceanbase/table`);
      }
    }

    // 冻结名单单调收缩校验：若某个过渡窄视图已被完整迁入，必须同步将其移出冻结白名单
    for (const frozenDomain of FROZEN_TRANSITIONAL_PARTIAL_REPOS) {
      expect(
        repoDomains.includes(frozenDomain),
        `Remove migrated domain "${frozenDomain}" from FROZEN_TRANSITIONAL_PARTIAL_REPOS`
      ).toBe(true);
    }

    expect(coreMongoCollections.length).toBe(fullMongoDomains.length);
    expect(coreOceanBaseDdls.length).toBe(oceanBaseDdlDomains.length);
  });

  it('enforces database-driver independence and forbids z.coerce.date() across every repo.type.ts and _shared helper (including Pro)', () => {
    const proDalReposRoot = path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';
    if (requirePro) {
      expect(
        fs.existsSync(proDalReposRoot),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proDalReposRoot}`
      ).toBe(true);
    }

    const repoRoots = [DAL_REPOS_ROOT];
    if (fs.existsSync(proDalReposRoot)) {
      repoRoots.push(proDalReposRoot);
    }

    const filesToCheck: string[] = [];
    for (const root of repoRoots) {
      for (const domain of discoverDalRepoDirs(root)) {
        const repoTypePath = path.join(root, domain, 'repo.type.ts');
        expect(
          fs.existsSync(repoTypePath),
          `Missing ${path.relative(REPO_ROOT, repoTypePath)}`
        ).toBe(true);
        filesToCheck.push(repoTypePath);
      }
      filesToCheck.push(...collectTsFilesInDir(path.join(root, '_shared')));
    }

    const driverLeakOffenders: string[] = [];
    const coerceDateOffenders: string[] = [];

    const printer = ts.createPrinter({ removeComments: true });
    for (const filePath of filesToCheck) {
      const rawSource = fs.readFileSync(filePath, 'utf8');
      const sourceFile = ts.createSourceFile(
        filePath,
        rawSource,
        ts.ScriptTarget.Latest,
        false,
        ts.ScriptKind.TS
      );
      const codeOnly = printer.printFile(sourceFile);
      const relPath = path.relative(REPO_ROOT, filePath);

      if (
        /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i.test(
          codeOnly
        )
      ) {
        driverLeakOffenders.push(relPath);
      }
      if (/\bz\.coerce\.date\s*\(/.test(codeOnly)) {
        coerceDateOffenders.push(relPath);
      }
    }

    expect(driverLeakOffenders).toEqual([]);
    expect(coerceDateOffenders).toEqual([]);
  });
});
