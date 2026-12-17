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

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const DAL_REPOS_ROOT = path.join(REPO_ROOT, 'packages/dal/db/repos');

/**
 * 严格冻结的过渡期窄视图部分仓储白名单（禁止新增，只能随完整集合迁移逐个缩减）。
 * 新集合必须以完整域仓储形式接入 `coreMongoCollections`；只读跨集合聚合必须进入 CQRS 只读视图白名单。
 */
const FROZEN_TRANSITIONAL_PARTIAL_REPOS = new Set<string>();

/** 独立跨集合只读 CQRS 视图仓储白名单（不拥有物理集合写契约与索引定义）。 */
const CQRS_READ_VIEW_REPOS = new Set([
  'adminTeamSelector',
  'datasetTrainingError',
  'evaluationRecovery'
]);

/** 跳过 OceanBase 建表的历史 Mongo-only 遗留表白名单（业务路径须经 `hasLegacyMongoSource()` 旁路）。 */
const LEGACY_MONGO_ONLY_REPOS = new Set(['datasetCollectionTag']);

/**
 * Phase 1B 待补齐 OceanBase 实现的存量仓储白名单（仅允许逐域移除实现后的仓储，严禁新增未实现 OB 的新表）：
 * 涵盖 75 张存量开源业务表（`appRegistration` 已就绪）+ 3 个开源 CQRS 只读视图。
 */
const PENDING_OCEANBASE_REPOS = new Set([
  'accountCancellation',
  'adminTeamSelector',
  'agentSkill',
  'agentSkillsVersion',
  'aiModel',
  'aiModelCatalog',
  'app',
  'appChatLog',
  'appLogKeys',
  'appRecord',
  'appTemplate',
  'appTemplateType',
  'appVersion',
  'chat',
  'chatCheckpoint',
  'chatFavouriteApp',
  'chatInputGuide',
  'chatItem',
  'chatItemResponse',
  'chatSetting',
  'chatSubagentItem',
  'countLimit',
  'dataset',
  'datasetCollection',
  'datasetCollectionTagV2',
  'datasetData',
  'datasetParseChunk',
  'datasetQaTraining',
  'datasetSynonym',
  'datasetSynonymMapping',
  'datasetTrainingError',
  'evalItem',
  'evaluation',
  'evaluationRecovery',
  'groupMember',
  'image',
  'llmRequestRecord',
  'mcpKey',
  'memberGroup',
  'modelStatusProbeRecord',
  'moderationRecord',
  'openApi',
  'openApiTag',
  'opsEvent',
  'opsPerfBucket',
  'opsPerfEvent',
  'org',
  'orgMember',
  'outLink',
  'pluginToolSecret',
  'resourcePermission',
  's3DownloadAlias',
  's3Ttl',
  's3UploadSession',
  'sandboxInstance',
  'systemInstanceConfig',
  'systemMigrationFailedRecord',
  'systemMigrationState',
  'systemModerationPlugin',
  'systemPluginTool',
  'systemPluginToolTag',
  'team',
  'teamAudit',
  'teamDiscountCoupon',
  'teamInstalledPlugin',
  'teamMember',
  'teamSubCoupon',
  'teamSubscription',
  'timerLock',
  'tmpData',
  'track',
  'ttsBuffer',
  'usage',
  'usageItem',
  'usageTask',
  'user',
  'userAccount',
  'vectorTask'
]);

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
  }, 120_000);

  it('validates coreOceanBaseDdlMigrations registry and executes them idempotently against OceanBase/SeekDB when URI is provided', async () => {
    await verifyOceanBaseDdlMigrationsIdempotent({
      scope: 'core',
      migrations: coreOceanBaseDdlMigrations,
      uri: process.env.FASTGPT_TEST_OCEANBASE_URI,
      required: process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1'
    });
  }, 120_000);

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
      pendingOceanBaseRepos: PENDING_OCEANBASE_REPOS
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
