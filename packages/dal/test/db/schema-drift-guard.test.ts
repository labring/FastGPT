import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  findDeprecatedMongoIndexTombstones,
  inspectDalContractPurity,
  inspectDalRegistryCompleteness,
  inspectRepoContractSourcePurity,
  verifyMongoCollectionsIndexSync,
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
  'memberGroup',
  'org',
  'teamMember',
  'user'
]);

/** 独立跨集合只读 CQRS 视图仓储白名单（不拥有物理集合写契约与索引定义）。 */
const CQRS_READ_VIEW_REPOS = new Set(['datasetTrainingError']);

describe('CI schema & index guardrails (Main OSS)', () => {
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

  it('enforces zero deprecated: true index tombstones across Main production Mongo schemas', () => {
    const offenders = findDeprecatedMongoIndexTombstones({
      scanRoots: [
        path.join(REPO_ROOT, 'packages/dal/db/repos'),
        path.join(REPO_ROOT, 'packages/service')
      ],
      baseDir: REPO_ROOT
    });

    expect(offenders).toEqual([]);
  });

  it('enforces whole-repo registration, frozen partial-repo allowlist, and OceanBase DDL completeness', () => {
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

  it('enforces database-driver independence (including pg, dynamic imports, operators) and forbids z.coerce.date() across Main repo.type.ts and _shared', () => {
    // 自检守卫本身覆盖 pg 类型导入、动态 import/require、驱动标识符、Mongo 操作符与 z.coerce.date()
    const synthetic = inspectRepoContractSourcePurity({
      filePath: 'packages/dal/db/repos/_shared/sample.ts',
      source: [
        "import type { Pool } from 'pg';",
        "import type { ClientConfig } from 'pg/lib/client';",
        "const m = require('mongoose');",
        "const d = import('mongodb');",
        "const op = '$set';",
        'const bad = z.coerce.date();',
        'export type T = Pool | ClientConfig | typeof m | typeof d | typeof op | typeof bad;'
      ].join('\n')
    });
    expect(synthetic.driverViolations).toEqual([
      'forbidden import "pg"',
      'forbidden import "pg/lib/client"',
      'forbidden import "mongoose"',
      'forbidden import "mongodb"',
      'forbidden Mongo operator literal "$set"'
    ]);
    expect(synthetic.hasCoerceDate).toBe(true);

    const report = inspectDalContractPurity({
      reposRoot: DAL_REPOS_ROOT,
      baseDir: REPO_ROOT
    });
    expect(report.missingRepoTypeFiles).toEqual([]);
    expect(report.driverLeakOffenders).toEqual([]);
    expect(report.coerceDateOffenders).toEqual([]);
  });
});
