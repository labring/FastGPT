import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  inspectDalRegistryCompleteness,
  verifyMongoCollectionsIndexSync,
  verifyOceanBaseDdlMigrationsIdempotent,
  verifyOceanBaseDdlsIdempotent
} from '@fastgpt/dal/testing/schemaGuard';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const DAL_REPOS_ROOT = path.join(REPO_ROOT, 'packages/dal/db/repos');

/**
 * 严格冻结的过渡期窄视图部分仓储白名单（禁止新增，只能随完整集合迁移逐个缩减）。
 * 新集合必须以完整域仓储形式接入 `coreMongoCollections`；只读跨集合聚合必须进入 CQRS 只读视图白名单。
 */
const FROZEN_TRANSITIONAL_PARTIAL_REPOS = new Set([
  'dataset',
  'datasetCollection',
  'org',
  'teamMember',
  'user'
]);

/** 独立跨集合只读 CQRS 视图仓储白名单（不拥有物理集合写契约与索引定义）。 */
const CQRS_READ_VIEW_REPOS = new Set(['datasetTrainingError']);

describe('CI schema & registry guardrails (Main OSS)', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('syncs coreMongoCollections additively with zero missing indexes or drift', async () => {
    const { syncReport, inspectReport } =
      await verifyMongoCollectionsIndexSync(coreMongoCollections);
    expect(syncReport.errors).toEqual([]);
    expect(inspectReport.missingIndexes).toEqual([]);
    expect(inspectReport.optionMismatches).toEqual([]);
    expect(inspectReport.extraManagedIndexes).toEqual([]);
  });

  it('executes coreOceanBaseDdls idempotently against real OceanBase/SeekDB when FASTGPT_TEST_OCEANBASE_URI is provided', async () => {
    await verifyOceanBaseDdlsIdempotent({
      ddls: coreOceanBaseDdls,
      uri: process.env.FASTGPT_TEST_OCEANBASE_URI,
      required: process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1'
    });
  });

  it('validates coreOceanBaseDdlMigrations registry and executes them idempotently against OceanBase/SeekDB when URI is provided', async () => {
    await verifyOceanBaseDdlMigrationsIdempotent({
      scope: 'core',
      migrations: coreOceanBaseDdlMigrations,
      uri: process.env.FASTGPT_TEST_OCEANBASE_URI,
      required: process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1'
    });
  });

  it('enforces whole-repo registration, repo.type.ts presence, frozen partial-repo allowlist, and OceanBase DDL completeness', () => {
    const violations = inspectDalRegistryCompleteness({
      reposRoot: DAL_REPOS_ROOT,
      registryFilePath: path.join(DAL_REPOS_ROOT, 'registry.ts'),
      registeredMongoCount: coreMongoCollections.length,
      registeredOceanBaseCount: coreOceanBaseDdls.length,
      frozenPartialRepos: FROZEN_TRANSITIONAL_PARTIAL_REPOS,
      cqrsReadViewRepos: CQRS_READ_VIEW_REPOS
    });

    expect(violations).toEqual([]);
  });
});
