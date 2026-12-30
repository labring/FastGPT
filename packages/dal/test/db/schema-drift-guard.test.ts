import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  inspectDalRegistryCompleteness,
  inspectOceanBaseCoverage,
  verifyMongoCollectionsIndexSync,
  verifyOceanBaseDdlMigrationsIdempotent,
  verifyOceanBaseDdlsIdempotent
} from '@fastgpt/dal/testing/schemaGuard';
import {
  CORE_CQRS_READ_VIEW_REPOS,
  CORE_LEGACY_MONGO_ONLY_REPOS
} from '../../testing/oceanbaseGaps';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const DAL_REPOS_ROOT = path.join(REPO_ROOT, 'packages/dal/db/repos');

/**
 * 严格冻结的过渡期窄视图部分仓储白名单（禁止新增，只能随完整集合迁移逐个缩减）。
 * 新集合必须以完整域仓储形式接入 `coreMongoCollections`；只读跨集合聚合必须进入 CQRS 只读视图白名单。
 */
const FROZEN_TRANSITIONAL_PARTIAL_REPOS = new Set<string>();

/** 独立跨集合只读 CQRS 视图仓储白名单（复用 `oceanbaseGaps` 单一事实源）。 */
const CQRS_READ_VIEW_REPOS = CORE_CQRS_READ_VIEW_REPOS;

/** 跳过 OceanBase 建表的历史 Mongo-only 遗留表白名单（业务路径须经 `hasLegacyMongoSource()` 旁路）。 */
const LEGACY_MONGO_ONLY_REPOS = CORE_LEGACY_MONGO_ONLY_REPOS;

/** 存量仓储已适配完成。新增仓储沿用独立 OceanBase 适配流程。 */
const PENDING_OCEANBASE_REPOS = new Set<string>();

/**
 * OceanBase GA 正式发布后冻结的已发布迁移校验和表（GA 前为空，并开启 `forbidAlterMigrations: true` 锁死原地 DDL 逐字对齐；
 * GA 发版时由 `$fastgpt-release-publish` 写入已发布迁移 SHA-256 并关闭 `forbidAlterMigrations`，强制后续表变更走 Expand-Contract 增量迁移）。
 */
const FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS: Readonly<Record<string, string>> = {};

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

  // 27 张核心表（含多索引与生成列）在 SeekDB 实库双轮建表/迁移耗时已逼近 120s，预留充足超时预算。
  it('executes coreOceanBaseDdls idempotently against real OceanBase/SeekDB when FASTGPT_TEST_OCEANBASE_URI is provided', async () => {
    await verifyOceanBaseDdlsIdempotent({
      ddls: coreOceanBaseDdls,
      uri: process.env.FASTGPT_TEST_OCEANBASE_URI,
      required: process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1'
    });
  }, 300_000);

  it('validates coreOceanBaseDdlMigrations registry and executes them idempotently against OceanBase/SeekDB when URI is provided', async () => {
    await verifyOceanBaseDdlMigrationsIdempotent({
      scope: 'core',
      migrations: coreOceanBaseDdlMigrations,
      expectedDdls: coreOceanBaseDdls,
      uri: process.env.FASTGPT_TEST_OCEANBASE_URI,
      required: process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1'
    });
  }, 300_000);

  it('enforces whole-repo registration, repo.type.ts presence, frozen partial-repo allowlist, and OceanBase DDL completeness', () => {
    const violations = inspectDalRegistryCompleteness({
      reposRoot: DAL_REPOS_ROOT,
      registryFilePath: path.join(DAL_REPOS_ROOT, 'registry.ts'),
      registeredMongoCount: coreMongoCollections.length,
      registeredOceanBaseCount: coreOceanBaseDdls.length,
      registeredOceanBaseDdls: coreOceanBaseDdls,
      frozenPartialRepos: FROZEN_TRANSITIONAL_PARTIAL_REPOS,
      cqrsReadViewRepos: CQRS_READ_VIEW_REPOS
    });

    expect(violations).toEqual([]);
  });

  it('tracks full-repo OceanBase coverage across all core table repos and CQRS read views without gaps', () => {
    const coverage = inspectOceanBaseCoverage({
      reposRoot: DAL_REPOS_ROOT,
      oceanBaseDdls: coreOceanBaseDdls,
      oceanBaseMigrations: coreOceanBaseDdlMigrations,
      legacyMongoOnlyRepos: LEGACY_MONGO_ONLY_REPOS,
      cqrsReadViewRepos: CQRS_READ_VIEW_REPOS,
      pendingOceanBaseRepos: PENDING_OCEANBASE_REPOS,
      frozenMigrationChecksums: FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS
    });

    expect(coverage.violations).toEqual([]);
    expect(coverage.legacyMongoOnlyRepos).toEqual(['datasetCollectionTag']);
    expect(coverage.coveredTableRepos).toContain('appRegistration');
    expect(coverage.coveredTableRepos.length + coverage.pendingTableRepos.length).toBe(
      coreMongoCollections.length - LEGACY_MONGO_ONLY_REPOS.size
    );
    expect(coverage.coveredViewRepos.length + coverage.pendingViewRepos.length).toBe(
      CQRS_READ_VIEW_REPOS.size
    );
  });
});
