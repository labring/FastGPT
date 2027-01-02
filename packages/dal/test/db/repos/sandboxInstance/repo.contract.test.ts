import { sql } from 'kysely';
import z from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Model } from 'mongoose';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  captureAndExplainOceanBaseQueries,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum,
  SandboxOperationTypeEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import { SANDBOX_WORKSPACE_VOLUME_NAME } from '@fastgpt/global/core/ai/sandbox/volume';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { getSandboxImageStoredForms } from '@fastgpt/global/core/ai/sandbox/image';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { injectRepo } from '../../../../db/container';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '../../../../db/errors';
import { inspectMongoIndexes } from '../../../../db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '../../../../db/runtime';
import { createManagedDbSession, runInTransaction } from '../../../../db/transaction';
import {
  SandboxInstanceCollectionName,
  sandboxInstanceMongoCollection,
  type SandboxInstanceMongoDoc
} from '../../../../db/repos/sandboxInstance/mongo/schema';
import { assertSandboxLifecycleInvariant } from '../../../../db/repos/_shared/sandboxInstance';
import {
  SANDBOX_INSTANCE_OCEANBASE_DDL,
  SandboxInstanceTableName,
  type SandboxInstanceDatabase
} from '../../../../db/repos/sandboxInstance/oceanbase/table';
import { SandboxInstanceRepoToken } from '../../../../db/repos/sandboxInstance/repo';
import {
  SandboxArchiveCandidateReadSchema,
  SandboxInstanceReadSchema,
  type SandboxArchiveCandidateCursor,
  type SandboxArchiveInfoType,
  type SandboxInstanceDTO,
  type SandboxInstanceRepository,
  type SandboxOpsStaleErrorPolicy
} from '../../../../db/repos/sandboxInstance/repo.type';

const STALE_TIMEOUT_MS = 60_000;
const CREATE_UNCERTAIN_TIMEOUT_MS = 240_000;

const TEST_STALE_POLICY: SandboxOpsStaleErrorPolicy = {
  staleOperationTimeoutMs: STALE_TIMEOUT_MS,
  createUncertainTimeoutMs: CREATE_UNCERTAIN_TIMEOUT_MS,
  inFlightCreatePhases: [
    { status: SandboxInstanceStatusEnum.provisioning, phase: 'claimed' },
    { status: SandboxInstanceStatusEnum.restoring, phase: 'volumeAssigned' },
    {
      status: SandboxInstanceStatusEnum.archiving,
      phase: 'claimed',
      previousStatus: SandboxInstanceStatusEnum.stopped
    }
  ]
};

describe('SandboxInstanceRepository OceanBase DDL, L0 SQL & dialect registration', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with 8 fg_ indexes and widened string identities', () => {
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `agent_sandbox_instances_v3`'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain('`sandbox_id` VARCHAR(191) NOT NULL');
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain('`source_id` VARCHAR(191) NOT NULL');
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain('`user_id` VARCHAR(1024) NOT NULL');
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      '`user_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`user_id`, 256)) STORED NOT NULL'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_sb_v3_provider_sandbox` (`provider`, `sandbox_id`)'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_sb_v3_source_unique` (`source_type`, `source_id`, `user_id_hash`)'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'KEY `fg_sb_v3_ws_claim` (`workspace_claim_name`)'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      '`has_extra_volume_claims` TINYINT(1) NOT NULL DEFAULT 1'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).not.toContain('JSON_EXTRACT');
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).not.toContain(
      '`has_extra_volume_claims` TINYINT(1) GENERATED ALWAYS AS'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'KEY `fg_sb_v3_extra_claims` (`has_extra_volume_claims`)'
    );
    expect(SANDBOX_INSTANCE_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and enforces lifecycle state invariants without Docker', async () => {
    const id = createEntityId();
    const now = new Date('2026-06-01T00:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely(() => ({
      rows: [
        {
          _id: id,
          provider: SANDBOX_PROVIDER,
          instance_id: null,
          sandbox_id: 'workflowbuilder-mock-1',
          source_type: ChatSourceTypeEnum.workflowBuilder,
          source_id: 'flow-1',
          user_id: 'user-1',
          status: SandboxInstanceStatusEnum.running,
          last_active_at: now,
          created_at: null,
          limit_json: 'corrupted-limit',
          storage_json: JSON.stringify({
            volumes: { name: 'workspace', claimName: 'claim-mock-1', mountPath: '/home/sandbox' }
          }),
          team_id: 'team-default',
          image: JSON.stringify({ repository: 'reg/img', tag: 'v2' }),
          version_id: null,
          operation_id: null,
          operation_type: null,
          operation_phase: null,
          operation_previous_status: null,
          operation_started_at: null,
          operation_heartbeat_at: null,
          operation_failed_at: null,
          operation_retry_after: null,
          operation_error: null
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(SandboxInstanceRepoToken);
    const loaded = await repo.findBySandboxId({ sandboxId: 'workflowbuilder-mock-1' });
    expect(loaded).toMatchObject({
      _id: id,
      sandboxId: 'workflowbuilder-mock-1',
      status: SandboxInstanceStatusEnum.running,
      image: 'reg/img:v2',
      limit: undefined,
      storage: {
        volumes: [
          {
            name: 'workspace',
            claimName: 'claim-mock-1',
            mountPath: '/home/sandbox'
          }
        ]
      }
    });
    expect(queries[0]?.sql).toContain('`agent_sandbox_instances_v3`');

    expect(() =>
      assertSandboxLifecycleInvariant({ status: SandboxInstanceStatusEnum.running })
    ).not.toThrow();
    expect(() =>
      assertSandboxLifecycleInvariant({ status: SandboxInstanceStatusEnum.archiving })
    ).toThrow('Status archiving requires archive operation');
    expect(() =>
      assertSandboxLifecycleInvariant({
        status: SandboxInstanceStatusEnum.running,
        operationType: SandboxOperationTypeEnum.stop
      })
    ).toThrow('Stable status running must not keep an operation');
  });

  it('decodes CAST(image AS CHAR) once for literal JSON strings, objects, and numeric scalars without double JSON.parse', async () => {
    const id = createEntityId();
    const now = new Date('2026-06-01T00:00:00.000Z');
    const makeRow = (image: string | null) => ({
      _id: id,
      provider: SANDBOX_PROVIDER,
      instance_id: null,
      sandbox_id: 'sb-image-decode',
      source_type: ChatSourceTypeEnum.app,
      source_id: 'app-1',
      user_id: 'user-1',
      status: SandboxInstanceStatusEnum.running,
      last_active_at: now,
      created_at: now,
      limit_json: null,
      storage_json: null,
      team_id: 'team-1',
      image,
      version_id: null,
      operation_id: null,
      operation_type: null,
      operation_phase: null,
      operation_previous_status: null,
      operation_started_at: null,
      operation_heartbeat_at: null,
      operation_failed_at: null,
      operation_retry_after: null,
      operation_error: null
    });

    const responses = [
      JSON.stringify('123'),
      JSON.stringify({ repository: 'reg/img', tag: 'v3' }),
      '123',
      null
    ];
    let idx = 0;
    const { db, queries } = createMockOceanBaseKysely(() => ({
      rows: [makeRow(responses[idx++] ?? null)]
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(SandboxInstanceRepoToken);
    expect((await repo.findBySandboxId({ sandboxId: 'sb-image-decode' }))?.image).toBe('123');
    expect((await repo.findBySandboxId({ sandboxId: 'sb-image-decode' }))?.image).toBe(
      'reg/img:v3'
    );
    expect((await repo.findBySandboxId({ sandboxId: 'sb-image-decode' }))?.image).toBeUndefined();
    expect((await repo.findBySandboxId({ sandboxId: 'sb-image-decode' }))?.image).toBeUndefined();
    expect(queries[0]?.sql).toContain('CAST(image AS CHAR)');
  });

  it('fails closed before issuing UPDATE or SELECT when OceanBase transactionRunner is missing', async () => {
    const { db, queries } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(SandboxInstanceRepoToken);
    await expect(
      repo.touchRunning({
        sandboxId: 'sb-no-tx',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        userId: 'user-1'
      })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      repo.claimOperation({
        resource: { sandboxId: 'sb-no-tx' },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop
      })
    ).rejects.toThrow(DbConfigurationError);
    expect(queries).toHaveLength(0);
  });

  it('registers both mongo and oceanbase backends when oceanBaseTables and oceanBaseDdls are configured', () => {
    const dualBackends = createContractBackends({
      mongoCollections: [sandboxInstanceMongoCollection],
      oceanBaseTables: [SandboxInstanceTableName],
      oceanBaseDdls: [SANDBOX_INSTANCE_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(dualBackends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

const backends = createContractBackends({
  mongoCollections: [sandboxInstanceMongoCollection],
  oceanBaseTables: [SandboxInstanceTableName],
  oceanBaseDdls: [SANDBOX_INSTANCE_OCEANBASE_DDL]
});

let seq = 0;
const nextIdentity = (tag = 'app') => {
  seq += 1;
  return {
    sandboxId: `sb-${tag}-${seq}`,
    sourceId: `src-${tag}-${seq}`,
    userId: `usr-${tag}-${seq}`
  };
};

describe.each(backends)('SandboxInstanceRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;
  let repo: SandboxInstanceRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(SandboxInstanceRepoToken);
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  const getMongoModel = () =>
    getDbRuntime('mongo').bindMongoModel<SandboxInstanceMongoDoc, Model<SandboxInstanceMongoDoc>>(
      sandboxInstanceMongoCollection
    );

  const getObExecutor = () => getOceanBaseExecutor<SandboxInstanceDatabase>();

  const extractRawWorkspaceClaim = (storage: unknown): string | null => {
    if (typeof storage !== 'object' || storage === null || Array.isArray(storage)) return null;
    const volumes = Reflect.get(storage, 'volumes');
    const list = Array.isArray(volumes)
      ? volumes
      : typeof volumes === 'object' && volumes !== null
        ? [volumes]
        : [];
    for (const item of list) {
      if (typeof item === 'object' && item !== null) {
        const name = Reflect.get(item, 'name');
        const claim = Reflect.get(item, 'claimName');
        if (
          name === SANDBOX_WORKSPACE_VOLUME_NAME &&
          typeof claim === 'string' &&
          claim.length > 0
        ) {
          return claim;
        }
      }
    }
    return null;
  };

  const toObRow = (doc: Record<string, unknown>) => {
    const op =
      typeof doc.operation === 'object' && doc.operation !== null
        ? (doc.operation as Record<string, unknown>)
        : undefined;
    const hasStorage =
      Object.hasOwn(doc, 'storage') && doc.storage !== undefined && doc.storage !== null;
    const hasLimit = Object.hasOwn(doc, 'limit') && doc.limit !== undefined && doc.limit !== null;
    const hasImage = Object.hasOwn(doc, 'image') && doc.image !== undefined && doc.image !== null;
    const workspaceClaimName = extractRawWorkspaceClaim(doc.storage);
    return {
      _id: typeof doc._id === 'string' ? doc._id : createEntityId(),
      provider: typeof doc.provider === 'string' ? doc.provider : SANDBOX_PROVIDER,
      instance_id: typeof doc.instanceId === 'string' ? doc.instanceId : null,
      sandbox_id: typeof doc.sandboxId === 'string' ? doc.sandboxId : '',
      source_type: typeof doc.sourceType === 'string' ? doc.sourceType : ChatSourceTypeEnum.app,
      source_id: typeof doc.sourceId === 'string' ? doc.sourceId : '',
      user_id: typeof doc.userId === 'string' ? doc.userId : '',
      status: typeof doc.status === 'string' ? doc.status : 'legacy_non_enum_status',
      last_active_at: doc.lastActiveAt instanceof Date ? doc.lastActiveAt : new Date(),
      created_at:
        doc.createdAt === null ? null : doc.createdAt instanceof Date ? doc.createdAt : new Date(),
      limit_json: hasLimit ? JSON.stringify(doc.limit) : null,
      storage_json: hasStorage ? JSON.stringify(doc.storage) : null,
      workspace_claim_name: workspaceClaimName,
      has_extra_volume_claims:
        doc.hasExtraVolumeClaims === 0 || doc.hasExtraVolumeClaims === 1
          ? doc.hasExtraVolumeClaims
          : sql<number>`DEFAULT`,
      team_id: doc.teamId === null ? null : typeof doc.teamId === 'string' ? doc.teamId : null,
      image: hasImage ? JSON.stringify(doc.image) : null,
      version_id: typeof doc.versionId === 'string' ? doc.versionId : null,
      operation_id: op && typeof op.id === 'string' ? op.id : null,
      operation_type: op && typeof op.type === 'string' ? op.type : op ? 'legacy_op' : null,
      operation_phase: op && typeof op.phase === 'string' ? op.phase : null,
      operation_previous_status:
        op && typeof op.previousStatus === 'string' ? op.previousStatus : null,
      operation_started_at: op?.startedAt instanceof Date ? op.startedAt : null,
      operation_heartbeat_at: op?.heartbeatAt instanceof Date ? op.heartbeatAt : null,
      operation_failed_at: op?.failedAt instanceof Date ? op.failedAt : null,
      operation_retry_after: op?.retryAfter instanceof Date ? op.retryAfter : null,
      operation_error: op && typeof op.error === 'string' ? op.error : null
    };
  };

  const insertRawCompatRow = async (row: Record<string, unknown>) => {
    if (ctx.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: SandboxInstanceCollectionName,
        row
      });
      return;
    }
    await ctx.insertRawRow({
      table: SandboxInstanceTableName,
      row: toObRow(row)
    });
  };

  const seedRunning = async (overrides: Partial<Record<string, unknown>> = {}) => {
    const identity = nextIdentity();
    const now = new Date('2026-06-01T00:00:00.000Z');
    const row = {
      provider: SANDBOX_PROVIDER,
      sourceType: ChatSourceTypeEnum.app,
      ...identity,
      teamId: 'team-default',
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: now,
      createdAt: now,
      ...overrides
    };
    await insertRawCompatRow(row);
    return (await repo.findBySandboxId({ sandboxId: String(row.sandboxId) }))!;
  };

  it('creates provisioning claims idempotently, never upserts running rows, and enforces CAS fencing', async () => {
    const identity = nextIdentity('prov');

    const first = await repo.createProvisioning({
      data: {
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-a',
        image: '  registry.local/sandbox:v1  ',
        limit: { cpuCount: 2, memoryMiB: 2048 },
        storage: {
          mountPath: '/home/sandbox',
          volumes: [
            {
              name: 'workspace',
              claimName: 'claim-gen-0',
              mountPath: '/home/sandbox'
            }
          ]
        }
      }
    });
    expect(first.created).toBe(true);
    expect(first.instance?._id).toMatch(/^[a-f0-9]{24}$/);
    expect(first.instance).toMatchObject({
      provider: SANDBOX_PROVIDER,
      status: SandboxInstanceStatusEnum.provisioning,
      image: 'registry.local/sandbox:v1',
      limit: { cpuCount: 2, memoryMiB: 2048 },
      operation: {
        type: SandboxOperationTypeEnum.provision,
        phase: 'claimed'
      }
    });

    // 重复创建命中唯一键时返回已有逻辑记录（非事务下）
    const duplicate = await repo.createProvisioning({
      data: {
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-a'
      }
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.instance?._id).toBe(first.instance?._id);

    // 过渡态不可被 touchRunning 或 updateRunningBySandboxId 触碰
    await expect(
      repo.touchRunning({
        ...identity,
        sourceType: ChatSourceTypeEnum.app
      })
    ).resolves.toBeNull();
    await expect(
      repo.updateRunningBySandboxId({
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        versionId: 'v-blocked'
      })
    ).resolves.toBeNull();

    // 旧 token 无法完成发布
    const opId = first.instance!.operation!.id;
    await expect(
      repo.completeOperation({
        resource: first.instance!,
        operationId: 'stale-token',
        fromStatus: SandboxInstanceStatusEnum.provisioning,
        status: SandboxInstanceStatusEnum.running,
        touchActive: true
      })
    ).resolves.toBeNull();

    // 正确 token 发布为 running 并清除 operation
    const published = await repo.completeOperation({
      resource: first.instance!,
      operationId: opId,
      fromStatus: SandboxInstanceStatusEnum.provisioning,
      status: SandboxInstanceStatusEnum.running,
      set: { instanceId: 'remote-1', versionId: 'v1' },
      touchActive: true
    });
    expect(published?.status).toBe(SandboxInstanceStatusEnum.running);
    expect(published?.operation).toBeUndefined();
    expect(published?.instanceId).toBe('remote-1');
    expect(published?.versionId).toBe('v1');

    // touchRunning 校验 workspace claimName CAS 且不覆盖 storage
    await expect(
      repo.touchRunning({
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'wrong-claim'
      })
    ).resolves.toBeNull();
    const touched = await repo.touchRunning({
      ...identity,
      sourceType: ChatSourceTypeEnum.app,
      expectedWorkspaceClaimName: 'claim-gen-0'
    });
    expect(touched?.storage?.volumes?.[0]?.claimName).toBe('claim-gen-0');

    // running 稳定态允许 updateRunningBySandboxId 更新稳定字段
    const updated = await repo.updateRunningBySandboxId({
      ...identity,
      sourceType: ChatSourceTypeEnum.app,
      versionId: 'v2',
      touchActive: true
    });
    expect(updated?.versionId).toBe('v2');
  });

  it('advances, heartbeats, marks failed, completes with unset conflict resolution, and deletes with fencing', async () => {
    const running = await seedRunning({
      instanceId: 'remote-stop-1',
      storage: {
        mountPath: '/home/sandbox',
        volumes: [{ name: 'workspace', claimName: 'claim-stop-1', mountPath: '/home/sandbox' }]
      }
    });

    // matchInstanceIdentity 拦截过期 instanceId 或错误 claimName
    await expect(
      repo.claimOperation({
        resource: { ...running, instanceId: 'stale-remote' },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    const claimed = await repo.claimOperation({
      resource: running,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop,
      matchInstanceIdentity: true
    });
    expect(claimed?.status).toBe(SandboxInstanceStatusEnum.stopping);
    expect(claimed?.operation?.previousStatus).toBe(SandboxInstanceStatusEnum.running);

    const opId = claimed!.operation!.id;
    expect(
      await repo.touchOperationHeartbeat({
        resource: claimed!,
        operationId: opId,
        status: SandboxInstanceStatusEnum.stopping
      })
    ).toBe(true);
    expect(
      await repo.touchOperationHeartbeat({
        resource: claimed!,
        operationId: 'wrong-op',
        status: SandboxInstanceStatusEnum.stopping
      })
    ).toBe(false);

    const retryAt = new Date('2026-06-01T00:05:00.000Z');
    expect(
      await repo.markOperationFailed({
        resource: claimed!,
        operationId: opId,
        status: SandboxInstanceStatusEnum.stopping,
        error: 'transient 502',
        retryAfter: retryAt
      })
    ).toBe(true);

    // advanceOperation 清除失败字段并推进阶段；undefined 键不覆盖现有字段
    const advanced = await repo.advanceOperation({
      resource: claimed!,
      operationId: opId,
      status: SandboxInstanceStatusEnum.stopping,
      phase: 'providerStopped',
      set: { versionId: 'v-keep', instanceId: undefined }
    });
    expect(advanced?.operation?.phase).toBe('providerStopped');
    expect(advanced?.operation?.error).toBeUndefined();
    expect(advanced?.operation?.failedAt).toBeUndefined();
    expect(advanced?.operation?.retryAfter).toBeUndefined();
    expect(advanced?.instanceId).toBe('remote-stop-1');

    // completeOperation 当 set 写入 storage 时自动忽略路径冲突的 storage.volumes unset
    const archiveMeta = {
      objectKey: 'sandbox/archive-v2/sb/gen1.tar.zst',
      generation: 'gen1',
      format: 'tar.zst' as const,
      sizeBytes: 256,
      archivedAt: new Date('2026-06-01T00:10:00.000Z')
    };
    const archived = await repo.completeOperation({
      resource: advanced!,
      operationId: opId,
      fromStatus: SandboxInstanceStatusEnum.stopping,
      status: SandboxInstanceStatusEnum.archived,
      set: { storage: { archive: archiveMeta } },
      unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
    });
    expect(archived?.status).toBe(SandboxInstanceStatusEnum.archived);
    expect(archived?.instanceId).toBeUndefined();
    expect(archived?.storage).toEqual({ archive: archiveMeta });

    // 删除前必须先抢占 deleting token，旧 token 无法删除
    const deleting = await repo.claimOperation({
      resource: archived!,
      status: SandboxInstanceStatusEnum.deleting,
      type: SandboxOperationTypeEnum.delete
    });
    expect(
      await repo.deleteClaimed({
        resource: deleting!,
        operationId: 'wrong-token'
      })
    ).toBe(0);
    expect(
      await repo.deleteClaimed({
        resource: deleting!,
        operationId: deleting!.operation!.id
      })
    ).toBe(1);
    expect(await repo.existsBySandboxId({ sandboxId: running.sandboxId })).toBe(false);
  });

  it('enforces transaction rollback & conflict safety for createProvisioning and advanceOperation', async () => {
    const identity = nextIdentity('tx-rb');
    const prov = await repo.createProvisioning({
      data: {
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-tx'
      }
    });
    expect(prov.created).toBe(true);
    expect(
      await repo.existsBySandboxIdOrSource({
        sandboxId: identity.sandboxId,
        source: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: identity.sourceId,
          userId: identity.userId
        }
      })
    ).toBe(true);

    // 事务内回滚生效（advanceOperation）
    await expect(
      runInTransaction(
        async (tx) => {
          const adv = await repo.advanceOperation({
            resource: prov.instance!,
            operationId: prov.instance!.operation!.id,
            status: SandboxInstanceStatusEnum.provisioning,
            phase: 'providerEnsured',
            tx
          });
          expect(adv?.operation?.phase).toBe('providerEnsured');
          throw new Error('force rollback');
        },
        { repos: [SandboxInstanceRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    expect(
      (await repo.findBySandboxId({ sandboxId: prov.instance!.sandboxId }))?.operation?.phase
    ).toBe('claimed');

    // 活跃事务内触发 E11000 冲突必须映射为 DbTransactionConflictError（绝不复用已中止会话触发 251）
    await expect(
      runInTransaction(
        async (tx) =>
          repo.createProvisioning({
            data: {
              ...identity,
              sourceType: ChatSourceTypeEnum.app,
              teamId: 'team-tx'
            },
            tx
          }),
        { repos: [SandboxInstanceRepoToken], maxConflictRetries: 0 }
      )
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
  });

  it('enforces multi-tenant isolation, backfillTeamId, source queries, and chunked $in (>500 items)', async () => {
    const teamA1 = await seedRunning({ teamId: 'team-a', sourceType: ChatSourceTypeEnum.app });
    await seedRunning({ teamId: 'team-a', status: SandboxInstanceStatusEnum.stopped });
    await seedRunning({ teamId: 'team-b', sourceType: ChatSourceTypeEnum.workflowBuilder });
    const noTeam = await seedRunning({ teamId: undefined });
    const explicitNullTeam = nextIdentity('null-team');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...explicitNullTeam,
      sourceType: ChatSourceTypeEnum.app,
      teamId: null,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: new Date('2026-06-01T00:00:00.000Z'),
      createdAt: new Date('2026-06-01T00:00:00.000Z')
    });

    expect(await repo.countActive()).toBe(4);
    expect(await repo.countActive({ teamId: 'team-a' })).toBe(1);
    expect(await repo.countActive({ teamId: 'team-b' })).toBe(1);

    // backfillTeamId 兼容缺失与显式 null，绝不覆写已有 teamId
    expect(await repo.backfillTeamId({ sandboxId: noTeam.sandboxId, teamId: 'team-c' })).toBe(true);
    expect(await repo.backfillTeamId({ sandboxId: noTeam.sandboxId, teamId: 'team-d' })).toBe(
      false
    );
    expect(
      await repo.backfillTeamId({
        sandboxId: explicitNullTeam.sandboxId,
        teamId: 'team-null-fixed'
      })
    ).toBe(true);
    expect((await repo.findBySandboxId({ sandboxId: noTeam.sandboxId }))?.teamId).toBe('team-c');
    expect((await repo.findBySandboxId({ sandboxId: explicitNullTeam.sandboxId }))?.teamId).toBe(
      'team-null-fixed'
    );

    // findManyBySource 与 findBySandboxIdAndSource
    expect(
      (
        await repo.findManyBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: teamA1.sourceId
        })
      ).map((item) => item.sandboxId)
    ).toEqual([teamA1.sandboxId]);
    expect(
      (
        await repo.findBySandboxIdAndSource({
          sandboxId: teamA1.sandboxId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: teamA1.sourceId,
          status: SandboxInstanceStatusEnum.running
        })
      )?.sandboxId
    ).toBe(teamA1.sandboxId);
    await expect(
      repo.findManyBySource({
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        sourceId: 'helper-1'
      })
    ).rejects.toThrow('ChatAgentHelper source does not support sandbox resources');

    // 分片 $in 边界测试（DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 = 501，跨越至少 2 个 chunk）
    const totalChunkItems = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const claimTarget = 'claim-chunk-tail-501';
    const skillTarget = 'skill-chunk-tail-501';
    const tailDoc = await seedRunning({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillTarget,
      storage: {
        volumes: [{ name: 'workspace', claimName: claimTarget, mountPath: '/home/sandbox' }]
      }
    });

    const claimNames = Array.from({ length: totalChunkItems - 1 }, (_, i) => `claim-miss-${i}`);
    claimNames.push(claimTarget);
    expect(await repo.findExistingVolumeClaimNames({ claimNames })).toEqual([claimTarget]);

    const sandboxIds = Array.from({ length: totalChunkItems - 1 }, (_, i) => `sb-miss-${i}`);
    sandboxIds.push(tailDoc.sandboxId);
    const orphanSnaps = await repo.findOrphanReconcileSnapshotsBySandboxIds({ sandboxIds });
    expect(orphanSnaps.map((s) => s.sandboxId)).toEqual([tailDoc.sandboxId]);

    const skillIds = Array.from({ length: totalChunkItems - 1 }, (_, i) => `skill-miss-${i}`);
    skillIds.push(skillTarget);
    const skillDocs = await repo.findBySkillIds({ skillIds });
    expect(skillDocs.map((s) => s.sandboxId)).toEqual([tailDoc.sandboxId]);
  });

  it('maintains read/query symmetry for explicit null fields, dirty Mixed storage, and orphan GC fail-safe reads', async () => {
    const oldTime = new Date('2026-01-01T00:00:00.000Z');
    const now = new Date('2026-06-01T00:00:00.000Z');
    const runningNullOp = nextIdentity('null-op');
    const staleNullRetry = nextIdentity('null-retry');
    const dirtyLive = nextIdentity('dirty-gc');

    // 显式 operation: null 必须被 findArchiveCandidates / countArchiveCandidates / claimOperation / touchRunning 命中
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...runningNullOp,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: SandboxInstanceStatusEnum.running,
      operation: null,
      limit: { cpuCount: null, memoryMiB: 2048 },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    // 显式 operation.retryAfter: null 必须被 findStaleOperations 命中（与 ReadSchema 对称）
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...staleNullRetry,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: SandboxInstanceStatusEnum.stopping,
      operation: {
        id: 'op-null-retry',
        type: SandboxOperationTypeEnum.stop,
        phase: 'claimed',
        startedAt: oldTime,
        heartbeatAt: oldTime,
        retryAfter: null
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    // 脏记录 1（非法 status + 非字符串 volume/archive 字段）：GC 窄快照与卷引用查询必须保留绝不丢行
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...dirtyLive,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: 'legacy_unknown_status',
      instanceId: 'live-container-dirty',
      storage: {
        volumes: [
          { claimName: 123 },
          { name: 'workspace', claimName: 'claim-dirty-live', mountPath: '/home/sandbox' }
        ],
        archive: {
          objectKey: 'sandbox/archive-v2/dirty.tar.zst',
          sizeBytes: Number.NaN,
          archivedAt: 'not-a-date'
        }
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    // 脏记录 2（非字符串 status / instanceId / operation.id + 混合脏 volumes）：权威窄读同样绝不丢行
    const dirtyNonString = nextIdentity('dirty-non-string');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...dirtyNonString,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: 42,
      instanceId: 999,
      operation: { id: 777 },
      storage: {
        volumes: [{ claimName: 123 }, { claimName: 'claim-dirty-nonstring' }, 'bad-entry']
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    // 脏记录 3（单对象 storage.volumes，无数组包裹）与脏记录 4（数组 claimName）：与 Mongo 点路径匹配对称，v3 卷引用与对账快照均不得丢卷
    const singleObjVol = nextIdentity('single-obj-vol');
    const singleObjNamedVol = nextIdentity('single-obj-named-vol');
    const arrayClaimVol = nextIdentity('array-claim-vol');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...singleObjVol,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: { claimName: 'claim-single-object-only' }
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...singleObjNamedVol,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: {
          name: 'workspace',
          claimName: 'claim-single-object-named',
          mountPath: '/home/sandbox'
        }
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...arrayClaimVol,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-sym',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: [{ claimName: ['claim-array-1'] }]
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    const inactive = await repo.findArchiveCandidates({
      statuses: ['running'],
      inactiveBefore: now
    });
    expect(inactive.items.map((doc) => doc.sandboxId)).toEqual([runningNullOp.sandboxId]);
    const loadedRunning = await repo.findBySandboxId({ sandboxId: runningNullOp.sandboxId });
    expect(loadedRunning?.limit).toEqual({ cpuCount: undefined, memoryMiB: 2048 });
    expect(loadedRunning?.operation).toBeUndefined();

    expect(
      await repo.countArchiveCandidates({
        statuses: ['running'],
        inactiveBefore: now
      })
    ).toBe(1);

    const stale = await repo.findStaleOperations({
      statuses: [SandboxInstanceStatusEnum.stopping],
      heartbeatBefore: new Date(now.getTime() - STALE_TIMEOUT_MS),
      now
    });
    expect(stale.map((doc) => doc.sandboxId)).toEqual([staleNullRetry.sandboxId]);
    expect(stale[0]?.operation?.retryAfter).toBeUndefined();

    // 孤儿 GC 窄快照与卷引用检查必须保留脏记录与单对象 volumes，绝不误判为缺失导致误删活容器/PVC
    const orphanSnaps = await repo.findOrphanReconcileSnapshotsBySandboxIds({
      sandboxIds: [
        dirtyLive.sandboxId,
        dirtyNonString.sandboxId,
        singleObjVol.sandboxId,
        singleObjNamedVol.sandboxId,
        arrayClaimVol.sandboxId
      ]
    });
    expect(orphanSnaps).toHaveLength(5);
    const snapById = new Map(orphanSnaps.map((snap) => [snap.sandboxId, snap]));
    expect(snapById.get(dirtyLive.sandboxId)).toEqual({
      sandboxId: dirtyLive.sandboxId,
      status: 'legacy_unknown_status',
      instanceId: 'live-container-dirty',
      storage: { volumes: [{ claimName: undefined }, { claimName: 'claim-dirty-live' }] }
    });
    expect(snapById.get(dirtyNonString.sandboxId)).toEqual({
      sandboxId: dirtyNonString.sandboxId,
      status: ctx.dialect === 'mongo' ? undefined : 'legacy_non_enum_status',
      instanceId: undefined,
      operation: { id: undefined },
      storage: { volumes: [{ claimName: undefined }, { claimName: 'claim-dirty-nonstring' }] }
    });
    expect(snapById.get(singleObjVol.sandboxId)).toEqual({
      sandboxId: singleObjVol.sandboxId,
      status: SandboxInstanceStatusEnum.stopped,
      instanceId: undefined,
      storage: { volumes: [{ claimName: 'claim-single-object-only' }] }
    });
    expect(snapById.get(singleObjNamedVol.sandboxId)).toEqual({
      sandboxId: singleObjNamedVol.sandboxId,
      status: SandboxInstanceStatusEnum.stopped,
      instanceId: undefined,
      storage: { volumes: [{ claimName: 'claim-single-object-named' }] }
    });
    expect(snapById.get(arrayClaimVol.sandboxId)).toEqual({
      sandboxId: arrayClaimVol.sandboxId,
      status: SandboxInstanceStatusEnum.stopped,
      instanceId: undefined,
      storage: { volumes: [{ claimName: 'claim-array-1' }] }
    });
    expect(
      await repo.findExistingVolumeClaimNames({
        claimNames: [
          'claim-dirty-live',
          'claim-dirty-nonstring',
          'claim-single-object-only',
          'claim-single-object-named',
          'claim-array-1'
        ]
      })
    ).toEqual(
      expect.arrayContaining([
        'claim-dirty-live',
        'claim-dirty-nonstring',
        'claim-single-object-only',
        'claim-single-object-named',
        'claim-array-1'
      ])
    );

    const loadedNamedSingle = await repo.findBySandboxId({
      sandboxId: singleObjNamedVol.sandboxId
    });
    expect(loadedNamedSingle?.storage?.volumes).toEqual([
      {
        name: 'workspace',
        claimName: 'claim-single-object-named',
        mountPath: '/home/sandbox',
        subPath: undefined
      }
    ]);
    const singleObjStats = await repo.getOpsOverviewStats({
      now,
      staleErrorPolicy: TEST_STALE_POLICY,
      maxPerTeam: null
    });
    expect(singleObjStats.warmVolumeCount).toBe(2); // dirtyLive + singleObjNamedVol
  });

  it('enforces workspace claimName CAS symmetrically for single-object and array storage.volumes without relaxing same-element protection', async () => {
    const oldTime = new Date('2026-01-01T00:00:00.000Z');
    const singleRun = nextIdentity('single-cas');
    const singleOtherName = nextIdentity('single-other-name');
    const multiArrayRun = nextIdentity('array-cas');

    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...singleRun,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-cas',
      status: SandboxInstanceStatusEnum.running,
      instanceId: 'remote-single-1',
      storage: {
        volumes: {
          name: 'workspace',
          claimName: 'claim-single-gen-2',
          mountPath: '/home/sandbox'
        }
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...singleOtherName,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-cas',
      status: SandboxInstanceStatusEnum.running,
      instanceId: 'remote-single-other',
      storage: {
        volumes: {
          name: 'cache',
          claimName: 'claim-single-gen-2',
          mountPath: '/cache'
        }
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...multiArrayRun,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-cas',
      status: SandboxInstanceStatusEnum.running,
      instanceId: 'remote-array-1',
      storage: {
        volumes: [
          { name: 'workspace', claimName: 'claim-array-gen-2', mountPath: '/home/sandbox' },
          { name: 'cache', claimName: 'claim-array-gen-1', mountPath: '/cache' }
        ]
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    // 1. 单对象运行态实例：旧代次与 `$$` 聚合变量路径字符串必须被拒绝，当前代次允许 touchRunning 与锁内抢占 stop
    await expect(
      repo.touchRunning({
        ...singleRun,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'claim-single-gen-1'
      })
    ).resolves.toBeNull();
    await expect(
      repo.touchRunning({
        ...singleRun,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: '$$vol.claimName'
      })
    ).resolves.toBeNull();

    const touchedSingle = await repo.touchRunning({
      ...singleRun,
      sourceType: ChatSourceTypeEnum.app,
      expectedWorkspaceClaimName: 'claim-single-gen-2'
    });
    expect(touchedSingle).not.toBeNull();
    expect(touchedSingle!.lastActiveAt.getTime()).toBeGreaterThan(oldTime.getTime());
    expect(touchedSingle!.storage?.volumes).toEqual([
      {
        name: 'workspace',
        claimName: 'claim-single-gen-2',
        mountPath: '/home/sandbox',
        subPath: undefined
      }
    ]);

    // 旧代次快照抢占 stop 必须被拒绝
    await expect(
      repo.claimOperation({
        resource: {
          ...touchedSingle!,
          storage: {
            volumes: [{ name: 'workspace', claimName: 'claim-single-gen-1' }]
          }
        },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    // 匹配代次的单对象快照抢占 stop 成功
    const claimedSingle = await repo.claimOperation({
      resource: touchedSingle!,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop,
      matchInstanceIdentity: true
    });
    expect(claimedSingle?.status).toBe(SandboxInstanceStatusEnum.stopping);
    expect(claimedSingle?.operation?.type).toBe(SandboxOperationTypeEnum.stop);

    // 2. 单对象非 workspace 卷绝不因 claimName 相同而误匹配
    const loadedOtherSingle = await repo.findBySandboxId({ sandboxId: singleOtherName.sandboxId });
    await expect(
      repo.touchRunning({
        ...singleOtherName,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'claim-single-gen-2'
      })
    ).resolves.toBeNull();
    await expect(
      repo.claimOperation({
        resource: {
          ...loadedOtherSingle!,
          storage: {
            volumes: [{ name: 'workspace', claimName: 'claim-single-gen-2' }]
          }
        },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    // 3. 多卷数组必须约束 name='workspace' 与 claimName 落在同一元素（禁止跨元素匹配 cache 的旧 claimName）
    const loadedMultiArray = await repo.findBySandboxId({ sandboxId: multiArrayRun.sandboxId });
    await expect(
      repo.touchRunning({
        ...multiArrayRun,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'claim-array-gen-1'
      })
    ).resolves.toBeNull();
    await expect(
      repo.claimOperation({
        resource: {
          ...loadedMultiArray!,
          storage: {
            volumes: [{ name: 'workspace', claimName: 'claim-array-gen-1' }]
          }
        },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    const touchedMultiArray = await repo.touchRunning({
      ...multiArrayRun,
      sourceType: ChatSourceTypeEnum.app,
      expectedWorkspaceClaimName: 'claim-array-gen-2'
    });
    expect(touchedMultiArray).not.toBeNull();
    const claimedMultiArray = await repo.claimOperation({
      resource: touchedMultiArray!,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop,
      matchInstanceIdentity: true
    });
    expect(claimedMultiArray?.status).toBe(SandboxInstanceStatusEnum.stopping);
  });

  it('matches workspace volume name and claimName strictly byte-for-byte across touchRunning, claimOperation, and getOpsOverviewStats', async () => {
    const oldTime = new Date('2026-06-01T00:00:00.000Z');
    const upperVolume = nextIdentity('ws-upper');
    const lowerVolume = nextIdentity('ws-lower');
    const currentImageForms = getSandboxImageStoredForms('registry.example.com:5000/team/runtime');

    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...upperVolume,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-ws-case',
      status: SandboxInstanceStatusEnum.running,
      instanceId: 'remote-ws-upper',
      image: 'Registry.Example.com:5000/team/runtime',
      storage: {
        volumes: [{ name: 'WORKSPACE', claimName: 'pvc-upper', mountPath: '/home/sandbox' }]
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...lowerVolume,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-ws-case',
      status: SandboxInstanceStatusEnum.running,
      instanceId: 'remote-ws-lower',
      image: 'registry.example.com:5000/team/runtime ',
      storage: {
        volumes: [{ name: 'workspace', claimName: 'pvc-lower', mountPath: '/home/sandbox' }]
      },
      lastActiveAt: oldTime,
      createdAt: oldTime
    });

    const stats = await repo.getOpsOverviewStats({
      now: oldTime,
      staleErrorPolicy: TEST_STALE_POLICY,
      currentImageForms,
      maxPerTeam: null
    });
    expect(stats.warmVolumeCount).toBe(1);
    expect(stats.outdatedImageCount).toBe(2);

    const outdatedPage = await repo.findOpsInstancesPage({
      onlyOutdatedImage: true,
      currentImageForms,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now: oldTime
    });
    expect(outdatedPage.list.map((item) => item.sandboxId).sort()).toEqual(
      [upperVolume.sandboxId, lowerVolume.sandboxId].sort()
    );

    await expect(
      repo.touchRunning({
        ...upperVolume,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'pvc-upper'
      })
    ).resolves.toBeNull();

    const loadedUpper = await repo.findBySandboxId({ sandboxId: upperVolume.sandboxId });
    await expect(
      repo.claimOperation({
        resource: {
          ...loadedUpper!,
          storage: {
            volumes: [{ name: 'workspace', claimName: 'pvc-upper' }]
          }
        },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    await expect(
      repo.touchRunning({
        ...lowerVolume,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: 'pvc-lower '
      })
    ).resolves.toBeNull();

    const loadedLower = await repo.findBySandboxId({ sandboxId: lowerVolume.sandboxId });
    await expect(
      repo.claimOperation({
        resource: {
          ...loadedLower!,
          storage: {
            volumes: [{ name: 'workspace', claimName: 'pvc-lower ' }]
          }
        },
        status: SandboxInstanceStatusEnum.stopping,
        type: SandboxOperationTypeEnum.stop,
        matchInstanceIdentity: true
      })
    ).resolves.toBeNull();

    const touchedLower = await repo.touchRunning({
      ...lowerVolume,
      sourceType: ChatSourceTypeEnum.app,
      expectedWorkspaceClaimName: 'pvc-lower'
    });
    expect(touchedLower).not.toBeNull();
    expect(touchedLower!.lastActiveAt.getTime()).toBeGreaterThan(oldTime.getTime());
  });

  it('keeps Mixed storage read contract symmetric with ops stats/list/detail and post-write claimOperation', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const corruptedStorage = nextIdentity('mixed-corrupted');
    const badVolumeClaim = nextIdentity('mixed-bad-claim');

    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...corruptedStorage,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-mixed',
      status: SandboxInstanceStatusEnum.stopped,
      limit: 'corrupted-limit',
      storage: {
        volumes: 'corrupted',
        mountPath: 123,
        archive: {
          objectKey: 999,
          generation: 123,
          format: false,
          sizeBytes: Number.NaN,
          archivedAt: 'not-a-date'
        }
      },
      lastActiveAt: now,
      createdAt: now
    });
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...badVolumeClaim,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-mixed',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: [{ name: 'workspace', claimName: 123 }, 'not-an-object']
      },
      lastActiveAt: now,
      createdAt: now
    });

    const stats = await repo.getOpsOverviewStats({
      now,
      staleErrorPolicy: TEST_STALE_POLICY,
      maxPerTeam: null
    });
    expect(stats.total).toBe(2);
    expect(stats.stopped).toBe(2);
    expect(stats.warmVolumeCount).toBe(0);
    expect(stats.totalArchiveSizeBytes).toBe(0);

    const page = await repo.findOpsInstancesPage({
      teamId: 'team-mixed',
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(page.total).toBe(2);
    expect(page.list).toHaveLength(2);

    const loaded = await repo.findBySandboxId({ sandboxId: corruptedStorage.sandboxId });
    expect(loaded).not.toBeNull();
    expect(loaded?.limit).toBeUndefined();
    expect(loaded?.storage).toEqual({
      volumes: undefined,
      mountPath: undefined,
      archive: {
        objectKey: undefined,
        generation: undefined,
        format: undefined,
        sizeBytes: undefined,
        archivedAt: undefined
      }
    });

    const loadedBadClaim = await repo.findBySandboxId({ sandboxId: badVolumeClaim.sandboxId });
    expect(loadedBadClaim?.storage?.volumes).toEqual([
      { name: 'workspace', claimName: undefined, mountPath: undefined, subPath: undefined }
    ]);

    // 写后全量解析绝不能因历史 Mixed storage 脏字段抛错而留下悬挂 deleting 过渡态
    const claimed = await repo.claimOperation({
      resource: loaded!,
      status: SandboxInstanceStatusEnum.deleting,
      type: SandboxOperationTypeEnum.delete
    });
    expect(claimed?.status).toBe(SandboxInstanceStatusEnum.deleting);
    expect(claimed?.operation?.id).toBeTruthy();

    const deletedCount = await repo.deleteClaimed({
      resource: claimed!,
      operationId: claimed!.operation!.id
    });
    expect(deletedCount).toBe(1);
    expect(await repo.findBySandboxId({ sandboxId: corruptedStorage.sandboxId })).toBeNull();
  });

  it('paginates archive candidates via (lastActiveAt, _id) keyset and advances past dirty tail rows', async () => {
    const t1 = new Date('2026-05-01T00:00:00.000Z');
    const t2 = new Date('2026-05-02T00:00:00.000Z');
    const t3 = new Date('2026-05-03T00:00:00.000Z');

    const s1 = await seedRunning({ status: SandboxInstanceStatusEnum.stopped, lastActiveAt: t1 });
    const s2 = await seedRunning({ status: SandboxInstanceStatusEnum.stopped, lastActiveAt: t1 });
    // 同页尾插入一条缺少 sandboxId 的脏 stopped 文档，验证游标基于原始尾文档正常推进不停滞
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'dirty-tail-src',
      userId: 'dirty-tail-usr',
      status: SandboxInstanceStatusEnum.stopped,
      lastActiveAt: t2,
      createdAt: t2
    });
    const s3 = await seedRunning({ status: SandboxInstanceStatusEnum.running, lastActiveAt: t3 });
    await seedRunning({
      status: SandboxInstanceStatusEnum.stopped,
      lastActiveAt: new Date('2026-05-05T00:00:00.000Z')
    });

    expect(
      await repo.countArchiveCandidates({
        statuses: ['stopped', 'running'],
        activeAtOrBefore: t3
      })
    ).toBe(4);

    const collected: string[] = [];
    let cursor: SandboxArchiveCandidateCursor | undefined;
    let pages = 0;
    while (pages < 5) {
      pages += 1;
      const page = await repo.findArchiveCandidates({
        statuses: ['stopped', 'running'],
        activeAtOrBefore: t3,
        cursor,
        limit: 2
      });
      collected.push(...page.items.map((item) => item.sandboxId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    expect(collected).toEqual(
      [
        [s1, s2].sort((a, b) => a._id.localeCompare(b._id)).map((d) => d.sandboxId),
        [s3.sandboxId]
      ].flat()
    );
  });

  it('aggregates ops overview stats and filters ops pages with legacy image objects and dirty archive protection', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const currentImage = 'registry.example.com:5000/team/runtime:v2';
    const currentImageForms = getSandboxImageStoredForms(currentImage);

    // 1. 标准字符串最新镜像（running + warm volume）
    await seedRunning({
      teamId: 'team-hot',
      image: currentImage,
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-hot-1', mountPath: '/home/sandbox' }]
      },
      lastActiveAt: new Date(now.getTime() - 10_000)
    });
    // 2. 4.18.0 早期对象形态最新镜像（stopped）
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...nextIdentity('legacy-img-match'),
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-hot',
      status: SandboxInstanceStatusEnum.stopped,
      image: { repository: 'registry.example.com:5000/team/runtime', tag: 'v2' },
      lastActiveAt: new Date(now.getTime() - 20_000),
      createdAt: new Date(now.getTime() - 20_000)
    });
    // 3. 4.18.0 早期对象形态旧镜像（running）
    const outdatedId = nextIdentity('legacy-img-old');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...outdatedId,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-hot',
      status: SandboxInstanceStatusEnum.running,
      image: { repository: 'registry.example.com:5000/team/runtime', tag: 'v1' },
      lastActiveAt: new Date(now.getTime() - 30_000),
      createdAt: new Date(now.getTime() - 30_000)
    });
    // 4. 合法 archived（sizeBytes: 1024） + 大文件 archived（5 GiB >= 2^32） + 脏 archived（sizeBytes: NaN，不应污染总字节数）
    const largeArchiveSizeBytes = 5_000_000_000;
    await seedRunning({
      teamId: 'team-arch',
      status: SandboxInstanceStatusEnum.archived,
      storage: {
        archive: {
          objectKey: 'sandbox/archive-v2/ok.tar.zst',
          generation: 'g1',
          format: 'tar.zst',
          sizeBytes: 1024,
          archivedAt: new Date(now.getTime() - 40_000)
        }
      },
      lastActiveAt: new Date(now.getTime() - 40_000)
    });
    await seedRunning({
      teamId: 'team-arch',
      status: SandboxInstanceStatusEnum.archived,
      storage: {
        archive: {
          objectKey: 'sandbox/archive-v2/large.tar.zst',
          generation: 'g1',
          format: 'tar.zst',
          sizeBytes: largeArchiveSizeBytes,
          archivedAt: new Date(now.getTime() - 45_000)
        }
      },
      lastActiveAt: new Date(now.getTime() - 45_000)
    });
    const dirtyArchId = nextIdentity('dirty-arch');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...dirtyArchId,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-arch',
      status: SandboxInstanceStatusEnum.archived,
      storage: {
        archive: {
          objectKey: 'sandbox/archive-v2/nan.tar.zst',
          sizeBytes: Number.NaN,
          archivedAt: 'not-a-date'
        }
      },
      lastActiveAt: new Date(now.getTime() - 50_000),
      createdAt: new Date(now.getTime() - 50_000)
    });
    // 5. 异常过渡态（含显式 retryAfter: null 且 heartbeat 超时）
    const errId = nextIdentity('ops-err');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...errId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      teamId: 'team-err',
      status: SandboxInstanceStatusEnum.stopping,
      operation: {
        id: 'op-err',
        type: SandboxOperationTypeEnum.stop,
        phase: 'claimed',
        startedAt: new Date(now.getTime() - 120_000),
        heartbeatAt: new Date(now.getTime() - 90_000),
        retryAfter: null
      },
      lastActiveAt: new Date(now.getTime() - 60_000),
      createdAt: new Date(now.getTime() - 60_000)
    });

    const stats = await repo.getOpsOverviewStats({
      now,
      staleErrorPolicy: TEST_STALE_POLICY,
      currentImageForms,
      maxPerTeam: 2
    });
    expect(stats).toMatchObject({
      total: 7,
      activeCount: 3, // 2 running + 1 stopping
      running: 2,
      stopped: 1,
      archived: 3,
      transitional: 1,
      errorCount: 1,
      totalArchiveSizeBytes: 1024 + largeArchiveSizeBytes, // 含 >= 2^32 的大归档，且 NaN 未污染总和
      warmVolumeCount: 1,
      outdatedImageCount: 1,
      teamsAtLimitCount: 1
    });
    expect(stats.topTeams[0]).toEqual({
      teamId: 'team-hot',
      activeCount: 2,
      totalCount: 3
    });

    const outdatedPage = await repo.findOpsInstancesPage({
      onlyOutdatedImage: true,
      currentImageForms,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(outdatedPage.total).toBe(1);
    expect(outdatedPage.list[0]?.sandboxId).toBe(outdatedId.sandboxId);
    expect(outdatedPage.list[0]?.image).toBe('registry.example.com:5000/team/runtime:v1');

    const errorPage = await repo.findOpsInstancesPage({
      onlyError: true,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(errorPage.total).toBe(1);
    expect(errorPage.list[0]?.sandboxId).toBe(errId.sandboxId);

    // 关键词仅匹配 sandboxId/sourceId 及用户名解析出的 matchedUserIds，不匹配底层 teamId/userId 原文
    const byKeyword = await repo.findOpsInstancesPage({
      keyword: errId.sourceId,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(byKeyword.list.map((item: SandboxInstanceDTO) => item.sandboxId)).toEqual([
      errId.sandboxId
    ]);
    const byMatchedUser = await repo.findOpsInstancesPage({
      keyword: 'non-matching-id',
      matchedUserIds: [errId.userId],
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(byMatchedUser.list.map((item: SandboxInstanceDTO) => item.sandboxId)).toEqual([
      errId.sandboxId
    ]);
    const byExcludedTeam = await repo.findOpsInstancesPage({
      keyword: 'team-hot',
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(byExcludedTeam.total).toBe(0);

    // 含脏归档的页仍可正常解析输出，不抛 DbRecordCorruptedError
    const archivedPage = await repo.findOpsInstancesPage({
      status: SandboxInstanceStatusEnum.archived,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(archivedPage.total).toBe(3);
    expect(archivedPage.list).toHaveLength(3);
    const parsedDirty = archivedPage.list.find(
      (item: SandboxInstanceDTO) => item.sandboxId === dirtyArchId.sandboxId
    );
    expect(parsedDirty?.storage?.archive?.sizeBytes).toBeUndefined();
    expect(parsedDirty?.storage?.archive?.archivedAt).toBeUndefined();

    // 活跃事务内 getOpsOverviewStats 串行调度成对聚合并读己之写
    const txStats = await runInTransaction(
      (tx) =>
        repo.getOpsOverviewStats({
          now,
          staleErrorPolicy: TEST_STALE_POLICY,
          currentImageForms,
          maxPerTeam: null,
          tx
        }),
      { repos: [SandboxInstanceRepoToken] }
    );
    expect(txStats.total).toBe(7);
    expect(txStats.totalArchiveSizeBytes).toBe(1024 + largeArchiveSizeBytes);
    expect(txStats.teamsAtLimitCount).toBe(0);
  });

  it('supports PaginationPageSizeLimit (> 100) across consecutive findOpsInstancesPage pages without skipping rows', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const totalRows = 201;
    const pageSize = 200;
    const baseMs = now.getTime();
    const rawRows = Array.from({ length: totalRows }, (_, i) => {
      const identity = nextIdentity(`ops-page-${i}`);
      const ts = new Date(baseMs - i * 1000);
      return {
        provider: SANDBOX_PROVIDER,
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-ops-page',
        status: SandboxInstanceStatusEnum.stopped,
        lastActiveAt: ts,
        createdAt: ts
      };
    });
    if (ctx.dialect === 'mongo') {
      await getMongoModel().collection.insertMany(rawRows);
    } else {
      await getObExecutor()
        .insertInto(SandboxInstanceTableName)
        .values(rawRows.map((row) => toObRow(row)))
        .execute();
    }

    const page1 = await repo.findOpsInstancesPage({
      teamId: 'team-ops-page',
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize,
      now
    });
    const page2 = await repo.findOpsInstancesPage({
      teamId: 'team-ops-page',
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: pageSize,
      pageSize,
      now
    });

    expect(page1.total).toBe(totalRows);
    expect(page1.list).toHaveLength(pageSize);
    expect(page2.total).toBe(totalRows);
    expect(page2.list).toHaveLength(1);

    const combinedIds = [
      ...page1.list.map((item) => item.sandboxId),
      ...page2.list.map((item) => item.sandboxId)
    ];
    expect(combinedIds).toEqual(rawRows.map((row) => row.sandboxId));
    expect(new Set(combinedIds).size).toBe(totalRows);

    // 超出 PaginationPageSizeLimit 时按公共上限 500 截断，且不低于 201
    const fullPage = await repo.findOpsInstancesPage({
      teamId: 'team-ops-page',
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: PaginationPageSizeLimit + 50,
      now
    });
    expect(fullPage.total).toBe(totalRows);
    expect(fullPage.list).toHaveLength(totalRows);
  });

  it('enforces schema lifecycle invariants on stable and transitional states', async () => {
    if (ctx.dialect === 'mongo') {
      const model = getMongoModel();
      const base = {
        provider: SANDBOX_PROVIDER,
        sandboxId: 'validate-sb-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'validate-app-1',
        userId: 'validate-user-1',
        lastActiveAt: new Date(),
        createdAt: new Date()
      };

      await expect(new model({ ...base, status: 'running' }).validate()).resolves.toBeUndefined();
      await expect(new model({ ...base, status: 'archiving' }).validate()).rejects.toThrow(
        'Status archiving requires archive operation'
      );
      await expect(
        new model({
          ...base,
          status: 'archiving',
          operation: {
            id: 'op-wrong',
            type: 'stop',
            phase: 'claimed',
            startedAt: new Date(),
            heartbeatAt: new Date()
          }
        }).validate()
      ).rejects.toThrow('Status archiving requires archive operation');
      await expect(
        new model({
          ...base,
          status: 'running',
          operation: {
            id: 'op-stale',
            type: 'stop',
            phase: 'claimed',
            startedAt: new Date(),
            heartbeatAt: new Date()
          }
        }).validate()
      ).rejects.toThrow('Stable status running must not keep an operation');
    } else {
      expect(() => assertSandboxLifecycleInvariant({ status: 'running' })).not.toThrow();
      expect(() => assertSandboxLifecycleInvariant({ status: 'archiving' })).toThrow(
        'Status archiving requires archive operation'
      );
      expect(() =>
        assertSandboxLifecycleInvariant({ status: 'archiving', operationType: 'stop' })
      ).toThrow('Status archiving requires archive operation');
      expect(() =>
        assertSandboxLifecycleInvariant({ status: 'running', operationType: 'stop' })
      ).toThrow('Stable status running must not keep an operation');
      await expect(
        repo.claimOperation({
          resource: { sandboxId: 'validate-ob-1' },
          status: SandboxInstanceStatusEnum.archiving,
          type: SandboxOperationTypeEnum.stop
        })
      ).rejects.toThrow('Status archiving requires archive operation');
    }
  });

  it('uses declared indexes without COLLSCAN on core Mongo queries', async () => {
    if (backend.dialect !== 'mongo') return;
    const model = getMongoModel();
    const now = new Date('2026-06-01T00:00:00.000Z');
    const sample = await seedRunning({
      teamId: 'team-explain',
      lastActiveAt: new Date('2026-05-01T00:00:00.000Z'),
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-explain-1', mountPath: '/home/sandbox' }]
      }
    });
    await seedRunning({
      teamId: 'team-explain',
      status: SandboxInstanceStatusEnum.stopped,
      lastActiveAt: new Date('2026-05-01T00:00:00.000Z')
    });

    const bySandbox = await captureAndExplainMongoQuery({
      model,
      method: 'findOne',
      run: () => repo.findBySandboxId({ sandboxId: sample.sandboxId })
    });
    expect(bySandbox.explain.hasCollscan).toBe(false);
    expect(bySandbox.explain.usesIndex('provider_1_sandboxId_1')).toBe(true);

    const bySource = await captureAndExplainMongoQuery({
      model,
      method: 'findOne',
      run: () =>
        repo.findBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: sample.sourceId,
          userId: sample.userId
        })
    });
    expect(bySource.explain.hasCollscan).toBe(false);
    expect(bySource.explain.usesIndex('sourceType_1_sourceId_1_userId_1')).toBe(true);

    const archiveCand = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () =>
        repo.findArchiveCandidates({
          statuses: ['stopped'],
          inactiveBefore: now,
          limit: 10
        })
    });
    expect(archiveCand.explain.hasCollscan).toBe(false);
    expect(
      archiveCand.explain.usesIndex('status_1_lastActiveAt_1') ||
        archiveCand.explain.usesIndex('fg_sandbox_inst_last_active')
    ).toBe(true);

    const staleOps = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () =>
        repo.findStaleOperations({
          statuses: [SandboxInstanceStatusEnum.stopping],
          heartbeatBefore: now,
          now
        })
    });
    expect(staleOps.explain.hasCollscan).toBe(false);
    expect(
      staleOps.explain.usesIndex('status_1_operation.heartbeatAt_1') ||
        staleOps.explain.usesIndex('status_1_lastActiveAt_1')
    ).toBe(true);

    const claims = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () => repo.findExistingVolumeClaimNames({ claimNames: ['claim-explain-1'] })
    });
    expect(claims.explain.hasCollscan).toBe(false);
    expect(claims.explain.usesIndex('fg_sandbox_inst_claim_name')).toBe(true);

    const opsPage = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () =>
        repo.findOpsInstancesPage({
          staleErrorPolicy: TEST_STALE_POLICY,
          offset: 0,
          pageSize: 20,
          now
        })
    });
    expect(opsPage.explain.hasCollscan).toBe(false);
    expect(opsPage.explain.usesIndex('fg_sandbox_inst_last_active')).toBe(true);
    expect(opsPage.explain.hasSort).toBe(false);

    const touchExplain = await captureAndExplainMongoQuery({
      model,
      method: 'findOneAndUpdate',
      run: () =>
        repo.touchRunning({
          sandboxId: sample.sandboxId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: sample.sourceId,
          userId: sample.userId,
          expectedWorkspaceClaimName: 'claim-explain-1'
        })
    });
    expect(touchExplain.explain.hasCollscan).toBe(false);
    expect(
      touchExplain.explain.usesIndex('provider_1_sandboxId_1') ||
        touchExplain.explain.usesIndex('sourceType_1_sourceId_1_userId_1')
    ).toBe(true);

    const claimStopExplain = await captureAndExplainMongoQuery({
      model,
      method: 'findOneAndUpdate',
      run: () =>
        repo.claimOperation({
          resource: sample,
          status: SandboxInstanceStatusEnum.stopping,
          type: SandboxOperationTypeEnum.stop,
          matchInstanceIdentity: true
        })
    });
    expect(claimStopExplain.explain.hasCollscan).toBe(false);

    // 验证 teamId 活跃计数与团队聚合均走 { teamId: 1, status: 1 } 索引
    const teamAggExplain = inspectMongoExplainResult(
      await model
        .aggregate([
          { $match: { teamId: { $gt: '' } } },
          { $group: { _id: '$teamId', totalCount: { $sum: 1 } } }
        ])
        .explain('executionStats')
    );
    expect(teamAggExplain.hasCollscan).toBe(false);
    expect(teamAggExplain.usesIndex('teamId_1_status_1')).toBe(true);
  });

  it('maps unique conflict on updateRunningBySandboxId without mutating either running instance', async () => {
    const first = await seedRunning({ teamId: 'team-conflict-1' });
    const second = await seedRunning({ teamId: 'team-conflict-1' });

    await expect(
      repo.updateRunningBySandboxId({
        sandboxId: second.sandboxId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: first.sourceId,
        userId: first.userId,
        teamId: 'team-conflict-updated'
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const reloadedFirst = await repo.findBySandboxId({ sandboxId: first.sandboxId });
    const reloadedSecond = await repo.findBySandboxId({ sandboxId: second.sandboxId });
    expect(reloadedFirst?.sourceId).toBe(first.sourceId);
    expect(reloadedFirst?.teamId).toBe('team-conflict-1');
    expect(reloadedSecond?.sourceId).toBe(second.sourceId);
    expect(reloadedSecond?.teamId).toBe('team-conflict-1');
  });

  it('preserves 192/1024-char userIds, distinguishes same 191-char prefix users, and round-trips literal JSON string images', async () => {
    const sharedPrefix = 'u'.repeat(191);
    const user192A = `${sharedPrefix}A`;
    const user192B = `${sharedPrefix}B`;
    const user1024 = `${sharedPrefix}${'z'.repeat(1024 - 191)}`;
    const sourceId = `src-long-${createEntityId()}`;

    const createdA = await repo.createProvisioning({
      data: {
        sandboxId: `sb-u192a-${createEntityId()}`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        userId: user192A,
        teamId: 'team-long-user',
        image: '123'
      }
    });
    const createdB = await repo.createProvisioning({
      data: {
        sandboxId: `sb-u192b-${createEntityId()}`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        userId: user192B,
        teamId: 'team-long-user',
        image: '{"repository":"literal"}'
      }
    });
    const created1024 = await repo.createProvisioning({
      data: {
        sandboxId: `sb-u1024-${createEntityId()}`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        userId: user1024,
        teamId: 'team-long-user',
        image: 'true'
      }
    });
    expect(createdA.created).toBe(true);
    expect(createdB.created).toBe(true);
    expect(created1024.created).toBe(true);

    const foundA = await repo.findBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      userId: user192A
    });
    const foundB = await repo.findBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      userId: user192B
    });
    const found1024 = await repo.findBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      userId: user1024
    });
    expect(foundA?.userId).toBe(user192A);
    expect(foundA?.image).toBe('123');
    expect(foundB?.userId).toBe(user192B);
    expect(foundB?.image).toBe('{"repository":"literal"}');
    expect(found1024?.userId).toBe(user1024);
    expect(found1024?.image).toBe('true');

    // 验证相同 191 前缀不同 userId 在重复创建时仍各自独立，而完全相同 1024 字符 userId 命中唯一键
    const dup1024 = await repo.createProvisioning({
      data: {
        sandboxId: `sb-u1024-dup-${createEntityId()}`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        userId: user1024,
        teamId: 'team-long-user'
      }
    });
    expect(dup1024.created).toBe(false);
    expect(dup1024.instance?._id).toBe(created1024.instance?._id);

    expect(
      await repo.existsBySandboxIdOrSource({
        sandboxId: 'missing-sb',
        source: { sourceType: ChatSourceTypeEnum.app, sourceId, userId: user192A }
      })
    ).toBe(true);
    expect(
      await repo.findManyBySource({
        sourceType: ChatSourceTypeEnum.app,
        sourceId,
        userId: user192B
      })
    ).toHaveLength(1);
    const opsMatched = await repo.findOpsInstancesPage({
      matchedUserIds: [user1024],
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now: new Date('2026-06-01T00:00:00.000Z')
    });
    expect(opsMatched.list.map((item) => item.userId)).toEqual([user1024]);

    // 原始对象形态 image 往返一致
    const objSandbox = await seedRunning({
      teamId: 'team-long-user',
      image: { repository: 'reg/obj', tag: 'v9' }
    });
    expect((await repo.findBySandboxId({ sandboxId: objSandbox.sandboxId }))?.image).toBe(
      'reg/obj:v9'
    );
  });

  it('uses declared OceanBase indexes on core SeekDB queries without TABLE FULL SCAN', async () => {
    if (backend.dialect !== 'oceanbase') return;
    const obDb = getObExecutor();
    const now = new Date('2026-06-01T00:00:00.000Z');
    const target = await seedRunning({
      teamId: 'team-ob-explain',
      status: SandboxInstanceStatusEnum.stopped,
      lastActiveAt: new Date('2026-05-01T00:00:00.000Z'),
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-ob-explain-1', mountPath: '/workspace' }]
      }
    });
    await seedRunning({
      teamId: 'team-ob-explain',
      status: SandboxInstanceStatusEnum.stopping,
      lastActiveAt: new Date('2026-05-01T00:00:00.000Z'),
      operation: {
        id: 'op-stale-explain',
        type: SandboxOperationTypeEnum.stop,
        phase: 'claimed',
        previousStatus: SandboxInstanceStatusEnum.running,
        startedAt: new Date('2026-05-01T00:00:00.000Z'),
        heartbeatAt: new Date('2026-05-01T00:00:00.000Z')
      }
    });
    const noiseRows = Array.from({ length: 120 }, (_, i) =>
      toObRow({
        provider: SANDBOX_PROVIDER,
        sandboxId: `sb-noise-${i}-${createEntityId()}`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: `src-noise-${i}`,
        userId: `user-noise-${i}`,
        teamId: `team-noise-${i % 10}`,
        status:
          i % 2 === 0 ? SandboxInstanceStatusEnum.archived : SandboxInstanceStatusEnum.running,
        lastActiveAt: new Date(Date.UTC(2026, 4, 2, 0, 0, i % 60)),
        createdAt: now,
        hasExtraVolumeClaims: 0
      })
    );
    await obDb.insertInto(SandboxInstanceTableName).values(noiseRows).execute();
    await sql.raw(`ANALYZE TABLE \`${SandboxInstanceTableName}\``).execute(obDb);

    const { plans: bySandboxPlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: () => repo.findBySandboxId({ sandboxId: target.sandboxId })
    });
    expect(bySandboxPlans.some((p) => p.includes('fg_sb_v3_provider_sandbox'))).toBe(true);
    expect(bySandboxPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

    const { plans: bySourcePlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findBySource({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: target.sourceId,
          userId: target.userId
        })
    });
    expect(bySourcePlans.some((p) => p.includes('fg_sb_v3_source_unique'))).toBe(true);
    expect(bySourcePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

    const { plans: archivePlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findArchiveCandidates({
          statuses: ['stopped'],
          inactiveBefore: now,
          limit: 10
        })
    });
    expect(archivePlans.some((p) => p.includes('fg_sb_v3_status_active'))).toBe(true);
    expect(archivePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

    const { plans: stalePlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findStaleOperations({
          statuses: [SandboxInstanceStatusEnum.stopping],
          heartbeatBefore: now,
          now
        })
    });
    // 与 Mongo 计划断言对称：OR 分支下 SeekDB CBO 会在同前导列 status 的两个二级索引之间择优，均避免全表扫描。
    expect(
      stalePlans.some(
        (p) => p.includes('fg_sb_v3_status_op_hb') || p.includes('fg_sb_v3_status_active')
      )
    ).toBe(true);
    expect(stalePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

    const { plans: opsPagePlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findOpsInstancesPage({
          staleErrorPolicy: TEST_STALE_POLICY,
          offset: 0,
          pageSize: 10,
          now
        })
    });
    // 无筛选总览分页含两条 SQL：无 WHERE 的 COUNT(*) 与反向有序索引扫（SeekDB 对无过滤范围的索引序读输出 `fg_sb_v3_last_active,Reverse` + `limit(10)`，无 SORT 且非主表全扫）。
    const opsListPlan = opsPagePlans.find((p) =>
      p.includes('agent_sandbox_instances_v3(fg_sb_v3_last_active,Reverse)')
    );
    expect(opsListPlan).toBeDefined();
    expect(opsListPlan).toContain('limit(10)');
    expect(opsListPlan).not.toMatch(/\|SORT\s*\|/);
    expect(opsListPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*agent_sandbox_instances_v3\s*\|/);

    let claimMatches: string[] = [];
    const { plans: claimPlans } = await captureAndExplainOceanBaseQueries({
      db: obDb,
      run: async () => {
        claimMatches = await repo.findExistingVolumeClaimNames({
          claimNames: ['claim-ob-explain-1']
        });
      }
    });
    expect(claimMatches).toEqual(['claim-ob-explain-1']);
    expect(claimPlans.some((p) => p.includes('fg_sb_v3_ws_claim'))).toBe(true);
    expect(claimPlans.some((p) => p.includes('fg_sb_v3_extra_claims'))).toBe(true);
    expect(claimPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);
  });

  it('maintains writable has_extra_volume_claims across repository writes, unsets, raw DEFAULT 1 fallback, and heterogeneous storage shapes on SeekDB', async () => {
    if (backend.dialect !== 'oceanbase') return;
    const obDb = getObExecutor();
    const now = new Date('2026-06-01T00:00:00.000Z');

    const readVolumeColumns = async (sandboxId: string) => {
      const row = await obDb
        .selectFrom(SandboxInstanceTableName)
        .select(['workspace_claim_name', 'has_extra_volume_claims'])
        .where('sandbox_id', '=', sandboxId)
        .executeTakeFirstOrThrow();
      return {
        workspaceClaimName: row.workspace_claim_name,
        hasExtra: Number(row.has_extra_volume_claims)
      };
    };

    // 1. 原始 SQL 省略 has_extra_volume_claims 时依赖 DEFAULT 1 fail-safe 保守纳入回退扫描，绝不漏掉活跃 PVC
    const defaultId = createEntityId();
    const defaultSandboxId = `sb-default-extra-${defaultId}`;
    await sql`
      INSERT INTO \`agent_sandbox_instances_v3\` (
        \`_id\`, \`provider\`, \`sandbox_id\`, \`source_type\`, \`source_id\`, \`user_id\`,
        \`status\`, \`last_active_at\`, \`created_at\`, \`storage_json\`, \`workspace_claim_name\`, \`team_id\`
      ) VALUES (
        ${defaultId}, ${SANDBOX_PROVIDER}, ${defaultSandboxId}, ${ChatSourceTypeEnum.app},
        ${`src-default-${defaultId}`}, ${`user-default-${defaultId}`},
        ${SandboxInstanceStatusEnum.stopped}, ${now}, ${now},
        ${JSON.stringify([{ volumes: [{ name: 'workspace', claimName: 'claim-default-omitted' }] }])},
        ${null}, 'team-extra-flag'
      )
    `.execute(obDb);
    expect(await readVolumeColumns(defaultSandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 1
    });
    expect(
      await repo.findExistingVolumeClaimNames({ claimNames: ['claim-default-omitted'] })
    ).toEqual(['claim-default-omitted']);

    // 2. createProvisioning 写时维护覆盖空值、标准单卷、多卷、非 workspace、尾空格与纯空格
    const provisionCases: Array<{
      label: string;
      storage?: {
        volumes?: Array<{ name: string; claimName?: string; mountPath: string }>;
        mountPath?: string;
      };
      expectedWorkspaceClaim: string | null;
      expectedHasExtra: number;
    }> = [
      { label: 'no-storage', expectedWorkspaceClaim: null, expectedHasExtra: 0 },
      { label: 'empty-obj', storage: {}, expectedWorkspaceClaim: null, expectedHasExtra: 0 },
      {
        label: 'volumes-empty',
        storage: { volumes: [] },
        expectedWorkspaceClaim: null,
        expectedHasExtra: 0
      },
      {
        label: 'ws-missing-claim',
        storage: { volumes: [{ name: 'workspace', mountPath: '/workspace' }] },
        expectedWorkspaceClaim: null,
        expectedHasExtra: 0
      },
      {
        label: 'ws-empty-claim',
        storage: { volumes: [{ name: 'workspace', claimName: '', mountPath: '/workspace' }] },
        expectedWorkspaceClaim: null,
        expectedHasExtra: 0
      },
      {
        label: 'ws-single-match',
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-prov-std-1', mountPath: '/workspace' }]
        },
        expectedWorkspaceClaim: 'claim-prov-std-1',
        expectedHasExtra: 0
      },
      {
        label: 'ws-space-only-claim',
        storage: { volumes: [{ name: 'workspace', claimName: ' ', mountPath: '/workspace' }] },
        expectedWorkspaceClaim: ' ',
        expectedHasExtra: 0
      },
      {
        label: 'ws-trailing-space-claim',
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-create-pad ', mountPath: '/workspace' }]
        },
        expectedWorkspaceClaim: 'claim-create-pad ',
        expectedHasExtra: 0
      },
      {
        label: 'ws-name-trailing-space',
        storage: {
          volumes: [{ name: 'workspace ', claimName: 'claim-prov-ws-pad', mountPath: '/workspace' }]
        },
        expectedWorkspaceClaim: null,
        expectedHasExtra: 1
      },
      {
        label: 'multi-volume',
        storage: {
          volumes: [
            { name: 'workspace', claimName: 'claim-prov-multi-1', mountPath: '/workspace' },
            { name: 'cache', claimName: 'claim-prov-multi-2', mountPath: '/cache' }
          ]
        },
        expectedWorkspaceClaim: 'claim-prov-multi-1',
        expectedHasExtra: 1
      },
      {
        label: 'non-workspace-volume',
        storage: {
          volumes: [{ name: 'data', claimName: 'claim-prov-data-1', mountPath: '/data' }]
        },
        expectedWorkspaceClaim: null,
        expectedHasExtra: 1
      }
    ];
    for (const item of provisionCases) {
      const identity = nextIdentity(`prov-flag-${item.label}`);
      const created = await repo.createProvisioning({
        data: {
          ...identity,
          sourceType: ChatSourceTypeEnum.app,
          teamId: 'team-extra-flag',
          ...(item.storage !== undefined ? { storage: item.storage } : {})
        }
      });
      expect(created.created, `label=${item.label}`).toBe(true);
      expect(await readVolumeColumns(identity.sandboxId), `label=${item.label}`).toEqual({
        workspaceClaimName: item.expectedWorkspaceClaim,
        hasExtra: item.expectedHasExtra
      });
    }
    expect(
      await repo.findExistingVolumeClaimNames({
        claimNames: [
          ' ',
          'claim-create-pad ',
          'claim-create-pad',
          'claim-prov-ws-pad',
          'claim-prov-multi-1',
          'claim-prov-multi-2',
          'claim-prov-data-1'
        ]
      })
    ).toEqual(
      expect.arrayContaining([
        ' ',
        'claim-create-pad ',
        'claim-prov-ws-pad',
        'claim-prov-multi-1',
        'claim-prov-multi-2',
        'claim-prov-data-1'
      ])
    );
    expect(await repo.findExistingVolumeClaimNames({ claimNames: ['claim-create-pad'] })).toEqual(
      []
    );

    // 3. claimOperation / advanceOperation / completeOperation（含 unset storage.volumes / mountPath / set 覆盖）同步维护
    const transitionIdentity = nextIdentity('tr-init');
    const transitionProv = await repo.createProvisioning({
      data: {
        ...transitionIdentity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-extra-flag',
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-tr-init', mountPath: '/workspace' }]
        }
      }
    });
    expect(transitionProv.created).toBe(true);
    const transitionTarget = await repo.completeOperation({
      resource: transitionProv.instance!,
      operationId: transitionProv.instance!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.provisioning,
      status: SandboxInstanceStatusEnum.running
    });
    expect(transitionTarget).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: 'claim-tr-init',
      hasExtra: 0
    });
    const claimedMulti = await repo.claimOperation({
      resource: transitionTarget!,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop,
      set: {
        storage: {
          volumes: [
            { name: 'workspace', claimName: 'claim-tr-ws' },
            { name: 'data', claimName: 'claim-tr-extra' }
          ],
          mountPath: '/workspace'
        }
      }
    });
    expect(claimedMulti).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: 'claim-tr-ws',
      hasExtra: 1
    });
    const advancedStd = await repo.advanceOperation({
      resource: claimedMulti!,
      operationId: claimedMulti!.operation!.id,
      status: SandboxInstanceStatusEnum.stopping,
      phase: 'stdBack',
      set: {
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-tr-std-back' }],
          mountPath: '/workspace'
        }
      }
    });
    expect(advancedStd).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: 'claim-tr-std-back',
      hasExtra: 0
    });
    const advancedDataOnly = await repo.advanceOperation({
      resource: advancedStd!,
      operationId: advancedStd!.operation!.id,
      status: SandboxInstanceStatusEnum.stopping,
      phase: 'dataOnly',
      set: {
        storage: {
          volumes: [{ name: 'data', claimName: 'claim-tr-data-only' }],
          mountPath: '/workspace'
        }
      }
    });
    expect(advancedDataOnly).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 1
    });
    // 仅 unset storage.mountPath 不应改变 volumes 或 has_extra_volume_claims
    const afterUnsetMount = await repo.completeOperation({
      resource: advancedDataOnly!,
      operationId: advancedDataOnly!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.stopping,
      status: SandboxInstanceStatusEnum.stopped,
      unset: ['storage.mountPath']
    });
    expect(afterUnsetMount).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 1
    });
    // unset storage.volumes 在 OBJECT 行上清零 workspace_claim_name 与 has_extra_volume_claims
    const reclaimObj = await repo.claimOperation({
      resource: afterUnsetMount!,
      status: SandboxInstanceStatusEnum.archiving,
      type: SandboxOperationTypeEnum.archive
    });
    const afterUnsetVolumes = await repo.completeOperation({
      resource: reclaimObj!,
      operationId: reclaimObj!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.archiving,
      status: SandboxInstanceStatusEnum.archived,
      unset: ['storage.volumes', 'storage.mountPath']
    });
    expect(afterUnsetVolumes).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 0
    });
    // 同轮同时传 set.storage 与 unset: ['storage.volumes'] 时以 set.storage 为准，保持 has_extra_volume_claims = 1
    const reclaimOverride = await repo.claimOperation({
      resource: afterUnsetVolumes!,
      status: SandboxInstanceStatusEnum.restoring,
      type: SandboxOperationTypeEnum.restore
    });
    const afterOverride = await repo.completeOperation({
      resource: reclaimOverride!,
      operationId: reclaimOverride!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.restoring,
      status: SandboxInstanceStatusEnum.stopped,
      set: {
        storage: {
          volumes: [{ name: 'data', claimName: 'claim-tr-override' }]
        }
      },
      unset: ['storage.volumes']
    });
    expect(afterOverride).not.toBeNull();
    expect(await readVolumeColumns(transitionTarget!.sandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 1
    });
    expect(await repo.findExistingVolumeClaimNames({ claimNames: ['claim-tr-override'] })).toEqual([
      'claim-tr-override'
    ]);

    // 非 OBJECT（数组）历史 storage_json 执行 unset storage.volumes 时 JSON_REMOVE 不生效，has_extra_volume_claims 必须保持 1
    const arrayTarget = await seedRunning({
      teamId: 'team-extra-flag',
      storage: [{ volumes: [{ name: 'workspace', claimName: 'claim-arr-keep-on-unset' }] }]
    });
    const claimedArray = await repo.claimOperation({
      resource: arrayTarget,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    const afterArrayUnset = await repo.completeOperation({
      resource: claimedArray!,
      operationId: claimedArray!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.stopping,
      status: SandboxInstanceStatusEnum.stopped,
      unset: ['storage.volumes']
    });
    expect(afterArrayUnset).not.toBeNull();
    expect(await readVolumeColumns(arrayTarget.sandboxId)).toEqual({
      workspaceClaimName: null,
      hasExtra: 1
    });
    expect(
      await repo.findExistingVolumeClaimNames({ claimNames: ['claim-arr-keep-on-unset'] })
    ).toEqual(['claim-arr-keep-on-unset']);

    // 4. 异构历史形态经原始插入省略 has_extra_volume_claims 时依赖 DEFAULT 1 fail-safe，并直接校验 PVC 命中/排除结果
    // （合法写形态已由步骤 2 的 repo.createProvisioning 覆盖，此处不再在测试内复制标记计算逻辑。）
    const rawHeterogeneousCases: Array<{
      label: string;
      storage: unknown;
      workspaceClaimName: string | null;
    }> = [
      { label: 'volumes-null', storage: { volumes: null }, workspaceClaimName: null },
      {
        label: 'ws-null-claim',
        storage: { volumes: [{ name: 'workspace', claimName: null }] },
        workspaceClaimName: null
      },
      {
        label: 'ws-single-match',
        storage: {
          volumes: [{ name: 'workspace', claimName: 'claim-std-1', mountPath: '/workspace' }]
        },
        workspaceClaimName: 'claim-std-1'
      },
      {
        label: 'ws-trailing-space-mismatch',
        storage: { volumes: [{ name: 'workspace', claimName: 'claim-pad ' }] },
        workspaceClaimName: 'claim-pad'
      },
      {
        label: 'ws-null-col-mismatch',
        storage: { volumes: [{ name: 'workspace', claimName: 'claim-missing-col' }] },
        workspaceClaimName: null
      },
      {
        label: 'ws-name-trailing-space',
        storage: { volumes: [{ name: 'workspace ', claimName: 'claim-ws-pad' }] },
        workspaceClaimName: 'claim-ws-pad'
      },
      {
        label: 'multi-volume',
        storage: {
          volumes: [
            { name: 'workspace', claimName: 'claim-multi-1' },
            { name: 'cache', claimName: 'claim-multi-2' }
          ]
        },
        workspaceClaimName: 'claim-multi-1'
      },
      {
        label: 'non-workspace-volume',
        storage: { volumes: [{ name: 'data', claimName: 'claim-data-1' }] },
        workspaceClaimName: null
      },
      {
        label: 'single-object-volumes',
        storage: { volumes: { name: 'workspace', claimName: 'claim-obj-1' } },
        workspaceClaimName: 'claim-obj-1'
      },
      {
        label: 'array-claim-name',
        storage: { volumes: [{ name: 'workspace', claimName: ['claim-arr-1'] }] },
        workspaceClaimName: null
      },
      {
        label: 'nested-object-claim-name',
        storage: { volumes: [{ name: 'workspace', claimName: { nested: 'claim-obj-nested' } }] },
        workspaceClaimName: null
      },
      {
        label: 'nested-array-volumes',
        storage: { volumes: [[{ name: 'workspace', claimName: 'claim-nested-arr-1' }]] },
        workspaceClaimName: null
      },
      {
        label: 'array-storage',
        storage: [{ volumes: [{ name: 'workspace', claimName: 'claim-arr-storage-1' }] }],
        workspaceClaimName: null
      }
    ];

    const idByLabel = new Map<string, string>();
    for (const item of rawHeterogeneousCases) {
      const id = createEntityId();
      idByLabel.set(item.label, id);
      await obDb
        .insertInto(SandboxInstanceTableName)
        .values({
          ...toObRow({
            _id: id,
            provider: SANDBOX_PROVIDER,
            sandboxId: `sb-extra-flag-${item.label}-${id}`,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: `src-extra-${item.label}`,
            userId: `user-extra-${item.label}`,
            teamId: 'team-extra-flag',
            status: SandboxInstanceStatusEnum.stopped,
            lastActiveAt: now,
            createdAt: now
          }),
          storage_json: JSON.stringify(item.storage),
          workspace_claim_name: item.workspaceClaimName
        })
        .execute();
    }

    const rows = await obDb
      .selectFrom(SandboxInstanceTableName)
      .select(['_id', 'has_extra_volume_claims'])
      .where('_id', 'in', Array.from(idByLabel.values()))
      .execute();
    const flagById = new Map(rows.map((row) => [row._id, Number(row.has_extra_volume_claims)]));

    for (const item of rawHeterogeneousCases) {
      const id = idByLabel.get(item.label)!;
      expect(flagById.get(id), `case=${item.label}`).toBe(1);
    }

    // 确认全部异构 PVC 名称精确命中，且去空格名称与嵌套对象非字符串值不会被误命中。
    const foundHeterogeneousClaims = await repo.findExistingVolumeClaimNames({
      claimNames: [
        'claim-std-1',
        'claim-pad ',
        'claim-pad',
        'claim-missing-col',
        'claim-ws-pad',
        'claim-multi-1',
        'claim-multi-2',
        'claim-data-1',
        'claim-obj-1',
        'claim-arr-1',
        'claim-obj-nested',
        'claim-nested-arr-1',
        'claim-arr-storage-1'
      ]
    });
    expect(foundHeterogeneousClaims.sort()).toEqual(
      [
        'claim-arr-1',
        'claim-arr-storage-1',
        'claim-data-1',
        'claim-missing-col',
        'claim-multi-1',
        'claim-multi-2',
        'claim-nested-arr-1',
        'claim-obj-1',
        'claim-pad ',
        'claim-std-1',
        'claim-ws-pad'
      ].sort()
    );
  });

  it('counts and lists empty legacy image object {} as outdated, bounds matchedUserIds parameters, preserves NO_BACKSLASH_ESCAPES LIKE, and roundtrips >64KiB operation_error', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const currentImageForms = getSandboxImageStoredForms('registry.example.com:5000/team/runtime');

    // 1. 脏对象 image = {} 缺失 repository：总览计数与 onlyOutdatedImage 列表在双库均必须计为旧镜像
    const emptyObjId = nextIdentity('empty-img-obj');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...emptyObjId,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-dirty-image',
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: now,
      createdAt: now,
      image: {}
    });
    const matchedCurrentId = nextIdentity('current-img-obj');
    await insertRawCompatRow({
      provider: SANDBOX_PROVIDER,
      ...matchedCurrentId,
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team-dirty-image',
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: now,
      createdAt: now,
      image: { repository: 'registry.example.com:5000/team/runtime' }
    });
    const dirtyStats = await repo.getOpsOverviewStats({
      now,
      staleErrorPolicy: TEST_STALE_POLICY,
      currentImageForms,
      maxPerTeam: null
    });
    expect(dirtyStats.outdatedImageCount).toBe(1);
    const dirtyOutdatedPage = await repo.findOpsInstancesPage({
      onlyOutdatedImage: true,
      currentImageForms,
      staleErrorPolicy: TEST_STALE_POLICY,
      offset: 0,
      pageSize: 10,
      now
    });
    expect(dirtyOutdatedPage.total).toBe(1);
    expect(dirtyOutdatedPage.list.map((item) => item.sandboxId)).toEqual([emptyObjId.sandboxId]);

    // 2. keyword + 1,001 个不同 matchedUserIds（含反斜杠、大小写区分及 keyword/userId 重叠去重）
    const slashUser = 'user\\slash_CaseA';
    const otherCaseUser = 'user\\slash_casea';
    const kwAndUser = await seedRunning({
      teamId: 'team-bounded-in',
      userId: slashUser,
      sourceId: 'kw-hit-source',
      lastActiveAt: new Date('2026-06-01T02:00:00.000Z')
    });
    const kwOnly = await seedRunning({
      teamId: 'team-bounded-in',
      userId: 'unrelated-user',
      sourceId: 'kw-hit-source',
      lastActiveAt: new Date('2026-06-01T03:00:00.000Z')
    });
    await seedRunning({
      teamId: 'team-bounded-in',
      userId: otherCaseUser,
      sourceId: 'other-source',
      lastActiveAt: new Date('2026-06-01T04:00:00.000Z')
    });
    const matchedUserIds = [
      slashUser,
      ...Array.from({ length: 1_000 }, (_, i) => `bulk-matched-user-${i}`)
    ];
    const lastUserTarget = await seedRunning({
      teamId: 'team-bounded-in',
      userId: 'bulk-matched-user-999',
      sourceId: 'tail-source',
      lastActiveAt: new Date('2026-06-01T01:00:00.000Z')
    });
    let maxParams = 0;
    const obExecutor = backend.dialect === 'oceanbase' ? getObExecutor().getExecutor() : undefined;
    const spy = obExecutor ? vi.spyOn(obExecutor, 'executeQuery') : undefined;
    let boundedPage: { total: number; list: SandboxInstanceDTO[] };
    try {
      boundedPage = await repo.findOpsInstancesPage({
        keyword: 'kw-hit-source',
        matchedUserIds,
        staleErrorPolicy: TEST_STALE_POLICY,
        offset: 0,
        pageSize: 10,
        now
      });
      if (spy) {
        for (const call of spy.mock.calls) {
          maxParams = Math.max(maxParams, call[0]?.parameters.length ?? 0);
        }
      }
    } finally {
      spy?.mockRestore();
    }
    expect(boundedPage.total).toBe(3);
    expect(boundedPage.list.map((item) => item.sandboxId)).toEqual([
      kwOnly.sandboxId,
      kwAndUser.sandboxId,
      lastUserTarget.sandboxId
    ]);
    if (backend.dialect === 'oceanbase') {
      expect(maxParams).toBeGreaterThan(0);
      expect(maxParams).toBeLessThanOrEqual(2_000);
    }

    // 3. NO_BACKSLASH_ESCAPES 会话下在同一连接验证单卷标量/多卷数组 PVC 双路索引命中、含反斜杠+%+_+! keyword 与 JSON_TABLE userId 匹配
    if (backend.dialect === 'oceanbase') {
      const scalarSpecialClaim = 'pvc\\scalar_100%_!';
      const arraySpecialClaim = 'pvc\\array_100%_!';
      const scalarIdentity = nextIdentity('no-backslash-scalar');
      const scalarProv = await repo.createProvisioning({
        data: {
          ...scalarIdentity,
          sourceId: 'src\\slash_100%_!',
          sourceType: ChatSourceTypeEnum.app,
          teamId: 'team-no-backslash',
          storage: {
            volumes: [{ name: 'workspace', claimName: scalarSpecialClaim, mountPath: '/workspace' }]
          }
        }
      });
      expect(scalarProv.created).toBe(true);
      const scalarClaimRow = await repo.completeOperation({
        resource: scalarProv.instance!,
        operationId: scalarProv.instance!.operation!.id,
        fromStatus: SandboxInstanceStatusEnum.provisioning,
        status: SandboxInstanceStatusEnum.running
      });
      expect(scalarClaimRow).not.toBeNull();
      const arrayClaimRow = await seedRunning({
        teamId: 'team-no-backslash',
        sourceId: 'src-array-claim',
        storage: {
          volumes: [{ name: 'workspace', claimName: [arraySpecialClaim], mountPath: '/workspace' }]
        }
      });
      await seedRunning({
        teamId: 'team-no-backslash',
        sourceId: 'src\\\\slash_100ab!'
      });
      const obDb = getObExecutor();
      const flagRows = await obDb
        .selectFrom(SandboxInstanceTableName)
        .select(['sandbox_id', 'has_extra_volume_claims'])
        .where('sandbox_id', 'in', [scalarClaimRow!.sandboxId, arrayClaimRow.sandboxId])
        .execute();
      const flagBySandbox = new Map(
        flagRows.map((row) => [row.sandbox_id, Number(row.has_extra_volume_claims)])
      );
      expect(flagBySandbox.get(scalarClaimRow!.sandboxId)).toBe(0);
      expect(flagBySandbox.get(arrayClaimRow.sandboxId)).toBe(1);

      await obDb.connection().execute(async (conn) => {
        const prevModeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
          conn
        );
        const prevMode = prevModeRow.rows[0]?.mode ?? '';
        const session = createManagedDbSession({
          dialect: 'oceanbase',
          datasource: 'main',
          nativeTx: conn
        });
        try {
          await sql
            .raw("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
            .execute(conn);
          let foundClaims: string[] = [];
          const { plans: noBackslashClaimPlans } = await captureAndExplainOceanBaseQueries({
            db: conn,
            explainDb: conn,
            run: async () => {
              foundClaims = await repo.findExistingVolumeClaimNames({
                claimNames: [scalarSpecialClaim, arraySpecialClaim],
                tx: session.session
              });
            }
          });
          expect(foundClaims.sort()).toEqual([arraySpecialClaim, scalarSpecialClaim].sort());
          expect(noBackslashClaimPlans).toHaveLength(2);
          expect(noBackslashClaimPlans.some((p) => p.includes('fg_sb_v3_ws_claim'))).toBe(true);
          expect(noBackslashClaimPlans.some((p) => p.includes('fg_sb_v3_extra_claims'))).toBe(true);
          expect(noBackslashClaimPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

          const specialKwPage = await repo.findOpsInstancesPage({
            keyword: 'SRC\\SLASH_100%_!',
            staleErrorPolicy: TEST_STALE_POLICY,
            offset: 0,
            pageSize: 10,
            now,
            tx: session.session
          });
          expect(specialKwPage.total).toBe(1);
          expect(specialKwPage.list[0]?.sandboxId).toBe(scalarClaimRow!.sandboxId);

          const slashPage = await repo.findOpsInstancesPage({
            matchedUserIds: [slashUser],
            staleErrorPolicy: TEST_STALE_POLICY,
            offset: 0,
            pageSize: 10,
            now,
            tx: session.session
          });
          expect(slashPage.total).toBe(1);
          expect(slashPage.list[0]?.sandboxId).toBe(kwAndUser.sandboxId);
        } finally {
          session.dispose('aborted');
          await sql`SET SESSION sql_mode = ${prevMode}`.execute(conn);
        }
      });
    }

    // 4. operation_error > 64 KiB（70,000 字节）经 markOperationFailed 写入与回读无截断
    const longErr = '中'.repeat(24_000); // 72,000 UTF-8 字节 > TEXT 65,535 上限
    const errResource = await seedRunning({ teamId: 'team-long-err' });
    const claimedForErr = await repo.claimOperation({
      resource: errResource,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    expect(claimedForErr?.operation?.id).toBeDefined();
    expect(
      await repo.markOperationFailed({
        resource: claimedForErr!,
        operationId: claimedForErr!.operation!.id,
        status: SandboxInstanceStatusEnum.stopping,
        error: longErr,
        retryAfter: new Date('2026-06-01T05:00:00.000Z')
      })
    ).toBe(true);
    const reloadedErr = await repo.findBySandboxId({ sandboxId: errResource.sandboxId });
    expect(reloadedErr?.operation?.error).toBe(longErr);
    expect(Buffer.byteLength(reloadedErr?.operation?.error ?? '', 'utf8')).toBe(72_000);
  });

  it('degrades unknown persisted enums on read, preserves truthy previousStatus, and fails closed on single-field mutations in claimOperation and archive candidate scan', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const baseOperation = {
      id: 'op-known-1',
      type: SandboxOperationTypeEnum.provision,
      phase: 'claimed',
      startedAt: now,
      heartbeatAt: now
    };

    const insertSingleFieldMutation = async (
      tag: string,
      overrides: Record<string, unknown>
    ): Promise<{ sandboxId: string; found: SandboxInstanceDTO }> => {
      const identity = nextIdentity(tag);
      await insertRawCompatRow({
        provider: SANDBOX_PROVIDER,
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        teamId: 'team-future',
        status: SandboxInstanceStatusEnum.running,
        lastActiveAt: now,
        createdAt: now,
        ...overrides
      });
      const found = await repo.findBySandboxId({ sandboxId: identity.sandboxId });
      expect(found).not.toBeNull();
      return { sandboxId: identity.sandboxId, found: found! };
    };

    const readRawCompatDoc = async (sandboxId: string) => {
      if (ctx.dialect === 'mongo') {
        return getMongoModel().findOne({ sandboxId }).lean();
      }
      const row = await getObExecutor()
        .selectFrom(SandboxInstanceTableName)
        .selectAll()
        .where('sandbox_id', '=', sandboxId)
        .executeTakeFirst();
      if (!row) return null;
      return {
        status: row.status,
        sourceType: row.source_type,
        operation: row.operation_id
          ? {
              id: row.operation_id,
              type: row.operation_type,
              previousStatus: row.operation_previous_status
            }
          : undefined
      };
    };

    // 1. 仅 status 变异为未来值：读回退 unknown，claimOperation（含缺省 status 的最小引用）拒绝抢占且原记录不变
    const unknownStatus = await insertSingleFieldMutation('future-status', {
      status: 'future_status'
    });
    expect(unknownStatus.found.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownStatus.found.sourceType).toBe(ChatSourceTypeEnum.app);
    expect(
      await repo.claimOperation({
        resource: unknownStatus.found,
        status: SandboxInstanceStatusEnum.deleting,
        type: SandboxOperationTypeEnum.delete
      })
    ).toBeNull();
    expect(
      await repo.claimOperation({
        resource: { _id: unknownStatus.found._id, sandboxId: unknownStatus.sandboxId },
        status: SandboxInstanceStatusEnum.deleting,
        type: SandboxOperationTypeEnum.delete
      })
    ).toBeNull();
    const rawStatusDoc = await readRawCompatDoc(unknownStatus.sandboxId);
    expect(rawStatusDoc?.status).toBe('future_status');
    expect(rawStatusDoc?.operation).toBeUndefined();

    // 2. 仅 sourceType 变异为未来值（running 无 operation）：读回退 unknown，claimOperation（含缺省 sourceType）拒绝且原记录仍为 running
    const unknownSource = await insertSingleFieldMutation('future-source', {
      sourceType: 'future_source_type'
    });
    expect(unknownSource.found.sourceType).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownSource.found.status).toBe(SandboxInstanceStatusEnum.running);
    expect(
      await repo.claimOperation({
        resource: unknownSource.found,
        status: SandboxInstanceStatusEnum.archiving,
        type: SandboxOperationTypeEnum.archive
      })
    ).toBeNull();
    expect(
      await repo.claimOperation({
        resource: {
          _id: unknownSource.found._id,
          sandboxId: unknownSource.sandboxId,
          status: SandboxInstanceStatusEnum.running
        },
        status: SandboxInstanceStatusEnum.archiving,
        type: SandboxOperationTypeEnum.archive
      })
    ).toBeNull();
    const rawSourceDoc = await readRawCompatDoc(unknownSource.sandboxId);
    expect(rawSourceDoc?.status).toBe(SandboxInstanceStatusEnum.running);
    expect(rawSourceDoc?.sourceType).toBe('future_source_type');
    expect(rawSourceDoc?.operation).toBeUndefined();

    // 3. 仅 operation.type 变异为未来值（有效 provisioning/claimed，无 previousStatus）：读回退 unknown，claimOperation 拒绝覆盖且保留原 operation.id
    const unknownOpType = await insertSingleFieldMutation('future-op-type', {
      status: SandboxInstanceStatusEnum.provisioning,
      operation: {
        ...baseOperation,
        id: 'op-future-type',
        type: 'future_op'
      }
    });
    expect(unknownOpType.found.status).toBe(SandboxInstanceStatusEnum.provisioning);
    expect(unknownOpType.found.sourceType).toBe(ChatSourceTypeEnum.app);
    expect(unknownOpType.found.operation?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownOpType.found.operation?.previousStatus).toBeUndefined();
    expect(
      await repo.claimOperation({
        resource: unknownOpType.found,
        status: SandboxInstanceStatusEnum.provisioning,
        type: SandboxOperationTypeEnum.provision
      })
    ).toBeNull();
    expect(
      await repo.claimOperation({
        resource: {
          ...unknownOpType.found,
          operation: {
            ...unknownOpType.found.operation!,
            type: SandboxOperationTypeEnum.provision
          }
        },
        status: SandboxInstanceStatusEnum.provisioning,
        type: SandboxOperationTypeEnum.provision
      })
    ).toBeNull();
    const rawOpTypeDoc = await readRawCompatDoc(unknownOpType.sandboxId);
    expect(rawOpTypeDoc?.status).toBe(SandboxInstanceStatusEnum.provisioning);
    expect(rawOpTypeDoc?.operation?.id).toBe('op-future-type');
    expect(rawOpTypeDoc?.operation?.type).toBe('future_op');

    // 4. 仅 operation.previousStatus 变异为未来值：读回退真值 unknown，claimOperation（含缺省前态）拒绝覆盖且保留原 operation.id
    const unknownPrev = await insertSingleFieldMutation('future-prev', {
      status: SandboxInstanceStatusEnum.provisioning,
      operation: {
        ...baseOperation,
        id: 'op-future-prev',
        previousStatus: 'future_stable_status'
      }
    });
    expect(unknownPrev.found.operation?.type).toBe(SandboxOperationTypeEnum.provision);
    expect(unknownPrev.found.operation?.previousStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(
      await repo.claimOperation({
        resource: unknownPrev.found,
        status: SandboxInstanceStatusEnum.provisioning,
        type: SandboxOperationTypeEnum.provision
      })
    ).toBeNull();
    expect(
      await repo.claimOperation({
        resource: {
          ...unknownPrev.found,
          operation: {
            ...unknownPrev.found.operation!,
            previousStatus: undefined
          }
        },
        status: SandboxInstanceStatusEnum.provisioning,
        type: SandboxOperationTypeEnum.provision
      })
    ).toBeNull();
    const rawPrevDoc = await readRawCompatDoc(unknownPrev.sandboxId);
    expect(rawPrevDoc?.status).toBe(SandboxInstanceStatusEnum.provisioning);
    expect(rawPrevDoc?.operation?.id).toBe('op-future-prev');
    expect(rawPrevDoc?.operation?.previousStatus).toBe('future_stable_status');

    // 归档候选窄读基线放行 stopped，对未知状态 fail-closed，绝不伪造为 stopped/running
    const validCandidate = SandboxArchiveCandidateReadSchema.safeParse({
      _id: unknownStatus.found._id,
      sandboxId: unknownStatus.sandboxId,
      status: SandboxInstanceStatusEnum.stopped,
      lastActiveAt: now
    });
    expect(validCandidate.success).toBe(true);

    const invalidCandidate = SandboxArchiveCandidateReadSchema.safeParse({
      _id: unknownStatus.found._id,
      sandboxId: unknownStatus.sandboxId,
      status: 'future_status',
      lastActiveAt: now
    });
    expect(invalidCandidate.success).toBe(false);
    if (!invalidCandidate.success) {
      expect(invalidCandidate.error.issues[0]).toMatchObject({
        code: 'invalid_value',
        path: ['status']
      });
    }
  });

  it('rejects foreign-dialect and log datasource DbSessions across repository methods', async () => {
    const foreignManaged = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: { foreignDialect: true }
    });
    const logManaged = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: { foreignDatasource: true }
    });
    try {
      const identity = nextIdentity('bad-tx');
      const now = new Date('2026-06-01T00:00:00.000Z');
      for (const badTx of [foreignManaged.session, logManaged.session]) {
        const pattern =
          badTx === foreignManaged.session ? /DbSession dialect mismatch/i : /datasource mismatch/i;
        await expect(
          repo.createProvisioning({
            data: { ...identity, sourceType: ChatSourceTypeEnum.app, teamId: 'team-x' },
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.claimOperation({
            resource: { sandboxId: identity.sandboxId },
            status: SandboxInstanceStatusEnum.stopping,
            type: SandboxOperationTypeEnum.stop,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.advanceOperation({
            resource: { sandboxId: identity.sandboxId },
            operationId: 'op-1',
            status: SandboxInstanceStatusEnum.stopping,
            phase: 'claimed',
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.touchOperationHeartbeat({
            resource: { sandboxId: identity.sandboxId },
            operationId: 'op-1',
            status: SandboxInstanceStatusEnum.stopping,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.markOperationFailed({
            resource: { sandboxId: identity.sandboxId },
            operationId: 'op-1',
            status: SandboxInstanceStatusEnum.stopping,
            error: 'err',
            retryAfter: now,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.completeOperation({
            resource: { sandboxId: identity.sandboxId },
            operationId: 'op-1',
            fromStatus: SandboxInstanceStatusEnum.stopping,
            status: SandboxInstanceStatusEnum.stopped,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.deleteClaimed({
            resource: { sandboxId: identity.sandboxId },
            operationId: 'op-1',
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.touchRunning({
            ...identity,
            sourceType: ChatSourceTypeEnum.app,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.updateRunningBySandboxId({
            ...identity,
            sourceType: ChatSourceTypeEnum.app,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.backfillTeamId({ sandboxId: identity.sandboxId, teamId: 't', tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findBySandboxId({ sandboxId: identity.sandboxId, tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findBySandboxIdAndSource({
            sandboxId: identity.sandboxId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: identity.sourceId,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.existsBySandboxId({ sandboxId: identity.sandboxId, tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findBySource({
            ...identity,
            sourceType: ChatSourceTypeEnum.app,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findManyBySource({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: identity.sourceId,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.existsBySandboxIdOrSource({
            sandboxId: identity.sandboxId,
            source: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: identity.sourceId,
              userId: identity.userId
            },
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.countArchiveCandidates({ statuses: ['stopped'], tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findArchiveCandidates({ statuses: ['stopped'], tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findStaleOperations({
            statuses: [SandboxInstanceStatusEnum.stopping],
            heartbeatBefore: now,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(repo.countActive({ tx: badTx })).rejects.toThrow(pattern);
        await expect(
          repo.findOrphanReconcileSnapshotsBySandboxIds({ sandboxIds: [], tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findExistingVolumeClaimNames({ claimNames: [], tx: badTx })
        ).rejects.toThrow(pattern);
        await expect(repo.findBySkillIds({ skillIds: [], tx: badTx })).rejects.toThrow(pattern);
        await expect(
          repo.getOpsOverviewStats({
            now,
            staleErrorPolicy: TEST_STALE_POLICY,
            maxPerTeam: null,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
        await expect(
          repo.findOpsInstancesPage({
            staleErrorPolicy: TEST_STALE_POLICY,
            offset: 0,
            pageSize: 10,
            now,
            tx: badTx
          })
        ).rejects.toThrow(pattern);
      }
    } finally {
      await foreignManaged.dispose();
      await logManaged.dispose();
    }
  });

  it('persists and tolerantly parses storage.backupState across dialects', async () => {
    const [snap, cleanAt] = [new Date('2026-06-01T00:30:00Z'), new Date('2026-06-01T01:00:00Z')];
    const bs = { lastSnapshotAt: snap, consecutiveBackupFailures: 2 };
    const running = await seedRunning({
      instanceId: 'inst-backup-state-1',
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-bs-1', mountPath: '/home/sandbox' }],
        mountPath: '/home/sandbox',
        backupState: bs
      }
    });
    expect(running.storage?.backupState).toEqual(bs);
    const claimed = await repo.claimOperation({
      resource: running,
      status: SandboxInstanceStatusEnum.stopping,
      type: SandboxOperationTypeEnum.stop
    });
    const nextBs = { lastSnapshotAt: snap, cleanStoppedAt: cleanAt, consecutiveBackupFailures: 0 };
    const stopped = await repo.completeOperation({
      resource: claimed!,
      operationId: claimed!.operation!.id,
      fromStatus: SandboxInstanceStatusEnum.stopping,
      status: SandboxInstanceStatusEnum.stopped,
      set: { storage: { ...running.storage, backupState: nextBs } },
      unset: ['instanceId']
    });
    expect(stopped?.storage?.backupState).toEqual(nextBs);
    for (const bad of [-3, Number.MAX_SAFE_INTEGER + 1]) {
      const storage = {
        backupState: {
          lastSnapshotAt: snap.toISOString(),
          cleanStoppedAt: 0,
          consecutiveBackupFailures: bad
        }
      };
      expect(SandboxInstanceReadSchema.parse({ ...running, storage }).storage?.backupState).toEqual(
        { lastSnapshotAt: snap }
      );
    }
  });

  describe.skipIf(backend.dialect !== 'mongo')(
    'periodic S3 backup repository methods (Mongo-first Type 2)',
    () => {
      const wsVol = (claimName: string) => [
        { name: SANDBOX_WORKSPACE_VOLUME_NAME, claimName, mountPath: '/home/sandbox' }
      ];
      const explainRun = async <T>(
        run: () => Promise<T>,
        opts?: { method?: 'find' | 'findOneAndUpdate'; idx?: string }
      ) => {
        let result!: T;
        const cap = await captureAndExplainMongoQuery({
          model: getMongoModel(),
          method: opts?.method ?? 'find',
          run: async () => void (result = await run())
        });
        expect(cap.explain).toMatchObject({ hasCollscan: false, hasSort: false });
        if (opts?.idx) expect(cap.explain.usesIndex(opts.idx)).toBe(true);
        return { result, explain: cap.explain };
      };

      it('queries running/stopped candidates with hybrid index pagination, overlapping archived noise isolation, and dirty field symmetry', async () => {
        const ts = [1, 2, 3, 4].map((m) => new Date(`2026-06-01T00:0${m}:00.000Z`));
        const noiseBase = {
          provider: SANDBOX_PROVIDER,
          sourceType: ChatSourceTypeEnum.app,
          status: SandboxInstanceStatusEnum.archived
        };
        await getMongoModel().insertMany(
          Array.from({ length: 120 }, (_, i) => ({
            ...noiseBase,
            sandboxId: `arch-noise-${i}`,
            sourceId: `src-arch-${i}`,
            userId: `u-arch-${i}`,
            teamId: `t-${i % 7}`,
            lastActiveAt: new Date(ts[0].getTime() + (i + 1) * 1000)
          }))
        );
        const running = await Promise.all(
          [ts[0], ts[1], ts[1], ts[1], ts[1], ts[1], ts[2]].map((lastActiveAt, i) =>
            seedRunning({ instanceId: `run-${i}`, lastActiveAt })
          )
        );
        const [findRun, findStop] = [
          repo.findRunningBackupCandidates!,
          repo.findStoppedBackupCandidates!
        ];
        const [stIdx, laIdx] = ['status_1_lastActiveAt_1', 'fg_sandbox_inst_last_active'];
        const runIds: string[] = [];
        let rCur: SandboxArchiveCandidateCursor | undefined;
        for (let p = 0; p < 4; p++) {
          const runPage = () => findRun({ cursor: rCur, limit: 2 });
          const res =
            p < 2
              ? await explainRun(runPage, { idx: p === 0 ? stIdx : laIdx })
              : { result: await runPage() };
          if ('explain' in res)
            expect(res.explain.explain.executionStats.totalKeysExamined).toBeLessThan(15);
          if (p === 0)
            expect(Object.keys(res.result.nextCursor ?? {}).sort()).toEqual(['id', 'lastActiveAt']);
          runIds.push(...res.result.items.map((i) => i.sandboxId));
          rCur = res.result.nextCursor;
        }
        expect([runIds.sort(), rCur]).toEqual([running.map((i) => i.sandboxId).sort(), undefined]);

        const st = (c: string, backupState?: unknown) => ({
          storage: { volumes: wsVol(c), ...(backupState !== undefined ? { backupState } : {}) }
        });
        const [sk, bigInt] = [ChatSourceTypeEnum.skillEdit, Number.MAX_SAFE_INTEGER + 1];
        const rawStopped = [
          [ts[0], st('c-s1')],
          [ts[1], st('c-s2', { cleanStoppedAt: null, consecutiveBackupFailures: 11 })],
          [ts[1], st('c-s0', { cleanStoppedAt: 0, consecutiveBackupFailures: 1.5 })],
          [ts[1], st('c-sb', { cleanStoppedAt: 'bad', consecutiveBackupFailures: 12.5 })],
          [ts[1], st('c-stale', { cleanStoppedAt: ts[0], consecutiveBackupFailures: -1 })],
          [ts[2], { instanceId: '', ...st('c-s3', null) }],
          [ts[2], st('c-snan', { consecutiveBackupFailures: Number.NaN })],
          [ts[2], st('c-sstr', { consecutiveBackupFailures: '12' })],
          [ts[2], st('c-sbig', { consecutiveBackupFailures: bigInt })],
          [ts[2], { sourceType: sk, versionId: 'v1', ...st('c-sk-ok') }],
          [ts[3], st('c-e1', { consecutiveBackupFailures: 12 })],
          [ts[3], st('c-e2', { cleanStoppedAt: ts[3] })],
          [ts[3], st('c-e2s', { cleanStoppedAt: ts[3].toISOString() })],
          [ts[3], { instanceId: 'orphan', ...st('c-e3') }],
          [ts[3], { sourceType: sk, versionId: '', ...st('c-sk-no') }],
          [ts[3], { sourceType: sk, ...st('c-sk-nil') }]
        ] as const;
        const stoppedRows = await Promise.all(
          rawStopped.map(([lastActiveAt, extra]) =>
            seedRunning({ status: SandboxInstanceStatusEnum.stopped, lastActiveAt, ...extra })
          )
        );
        const stopIds: string[] = [];
        let sCur: typeof rCur;
        for (let p = 0; p < 3; p++) {
          const stopPage = () =>
            findStop({ maxConsecutiveFailures: 12, cursor: sCur, limit: p < 2 ? 3 : 5 });
          const res =
            p < 2
              ? await explainRun(stopPage, { idx: p === 0 ? stIdx : laIdx })
              : { result: await stopPage() };
          if (p === 0 && 'explain' in res)
            expect(res.explain.explain.executionStats.totalKeysExamined).toBeLessThan(20);
          stopIds.push(...res.result.items.map((i) => i.sandboxId));
          sCur = res.result.nextCursor;
        }
        expect([stopIds.sort(), sCur]).toEqual([
          stoppedRows
            .slice(0, 10)
            .map((i) => i.sandboxId)
            .sort(),
          undefined
        ]);
      });

      it('enforces commitRunningBackup version/CAS, recordBackupFailure CAS, explain, and fail-closed tx/input validation', async () => {
        const [findRun, findStop, commit, fail] = [
          repo.findRunningBackupCandidates!,
          repo.findStoppedBackupCandidates!,
          repo.commitRunningBackup!,
          repo.recordBackupFailure!
        ];
        const [snap1, snap2] = [new Date('2026-06-01T01:00:00Z'), new Date('2026-06-01T02:00:00Z')];
        const mkArch = (g: string, archivedAt: Date): SandboxArchiveInfoType => ({
          objectKey: `sandbox/cas/${g}.tar.zst`,
          generation: g,
          format: 'tar.zst',
          sizeBytes: 128,
          archivedAt
        });
        const [oldArch, nextArch] = [mkArch('gen0', snap1), mkArch('gen1', snap2)];
        const bs0 = { lastSnapshotAt: snap2, consecutiveBackupFailures: 0 };
        const [doc, stoppedDoc, busyDoc, dirtyStopped, ...freshDocs] = await Promise.all([
          seedRunning({
            instanceId: 'inst-cas-1',
            versionId: 'v1',
            lastActiveAt: snap1,
            storage: { volumes: wsVol('claim-cas-1'), mountPath: '/home/sandbox', archive: oldArch }
          }),
          seedRunning({
            status: SandboxInstanceStatusEnum.stopped,
            storage: { volumes: wsVol('c-st') }
          }),
          seedRunning({ instanceId: 'inst-busy', storage: { volumes: wsVol('c-busy') } }),
          seedRunning({
            status: SandboxInstanceStatusEnum.stopped,
            storage: { volumes: wsVol('c-dirty'), backupState: null }
          }),
          ...[undefined, { objectKey: null }, { objectKey: '' }].map((rawArch) =>
            seedRunning({
              instanceId: 'inst-first',
              storage: { volumes: wsVol('claim-first'), ...(rawArch ? { archive: rawArch } : {}) }
            })
          )
        ]);
        for (const fresh of freshDocs) {
          const res = await commit({
            sandboxId: fresh.sandboxId,
            instanceId: 'inst-first',
            workspaceClaimName: 'claim-first',
            archive: nextArch,
            backupState: bs0
          });
          expect(res?.storage?.archive).toEqual(nextArch);
        }
        await repo.claimOperation({
          resource: busyDoc,
          status: SandboxInstanceStatusEnum.stopping,
          type: SandboxOperationTypeEnum.stop
        });
        const baseCommit = {
          sandboxId: doc.sandboxId,
          instanceId: 'inst-cas-1',
          workspaceClaimName: 'claim-cas-1',
          expectedArchiveObjectKey: oldArch.objectKey,
          expectedVersionId: 'v1',
          archive: nextArch,
          backupState: bs0
        };
        const baseFail = {
          sandboxId: doc.sandboxId,
          status: 'running' as const,
          instanceId: 'inst-cas-1',
          workspaceClaimName: 'claim-cas-1',
          expectedArchiveObjectKey: nextArch.objectKey,
          expectedConsecutiveFailures: 0,
          consecutiveBackupFailures: 3
        };
        const clr = { expectedArchiveObjectKey: undefined, expectedVersionId: undefined };
        for (const m of [
          { expectedArchiveObjectKey: undefined },
          { expectedArchiveObjectKey: 'sandbox/cas/wrong.tar.zst' },
          { expectedVersionId: 'v2' },
          { instanceId: 'inst-wrong' },
          { workspaceClaimName: 'claim-wrong' },
          { sandboxId: stoppedDoc.sandboxId, workspaceClaimName: 'c-st', ...clr },
          {
            sandboxId: busyDoc.sandboxId,
            instanceId: 'inst-busy',
            workspaceClaimName: 'c-busy',
            ...clr
          }
        ])
          expect(await commit({ ...baseCommit, ...m })).toBeNull();

        const pkOpts = { method: 'findOneAndUpdate' as const, idx: 'provider_1_sandboxId_1' };
        const committed = await explainRun(() => commit(baseCommit), pkOpts);
        expect(committed.result?.storage).toMatchObject({
          volumes: wsVol('claim-cas-1'),
          mountPath: '/home/sandbox',
          archive: nextArch,
          backupState: bs0
        });
        for (const bad of [
          { expectedArchiveObjectKey: oldArch.objectKey },
          { expectedConsecutiveFailures: 11 },
          { workspaceClaimName: 'claim-wrong' }
        ])
          expect(await fail({ ...baseFail, ...bad })).toBeNull();
        const failedRun = await explainRun(() => fail(baseFail), pkOpts);
        expect(failedRun.result?.storage?.backupState).toEqual({
          lastSnapshotAt: snap2,
          consecutiveBackupFailures: 3
        });
        const wrongClaimNext = {
          ...baseFail,
          workspaceClaimName: 'claim-wrong',
          expectedConsecutiveFailures: 3,
          consecutiveBackupFailures: 4
        };
        expect([
          await fail(wrongClaimNext),
          (await repo.findBySandboxId({ sandboxId: doc.sandboxId }))?.storage?.backupState
            ?.consecutiveBackupFailures
        ]).toEqual([null, 3]);

        for (const bs of [
          null,
          ...[1.5, -1, Number.NaN, '3', Number.MAX_SAFE_INTEGER + 1].map((v) => ({
            consecutiveBackupFailures: v
          }))
        ]) {
          const d = bs
            ? await seedRunning({
                status: SandboxInstanceStatusEnum.stopped,
                storage: { volumes: wsVol('c-df'), backupState: bs }
              })
            : dirtyStopped;
          const p = {
            sandboxId: d.sandboxId,
            status: 'stopped' as const,
            workspaceClaimName: bs ? 'c-df' : 'c-dirty',
            consecutiveBackupFailures: 1
          };
          expect(await fail({ ...p, expectedConsecutiveFailures: 1 })).toBeNull();
          expect(
            (await fail({ ...p, expectedConsecutiveFailures: 0 }))?.storage?.backupState
          ).toEqual({ consecutiveBackupFailures: 1 });
        }
        expect([
          await commit({ ...baseCommit, sandboxId: '' }),
          await fail({ ...baseFail, instanceId: undefined })
        ]).toEqual([null, null]);
        for (const bad of [
          () => findRun({ cursor: { lastActiveAt: snap1, id: 'bad-id' } }),
          () => findStop({ maxConsecutiveFailures: 0 }),
          () => commit({ ...baseCommit, expectedVersionId: '' }),
          () => commit({ ...baseCommit, archive: { ...nextArch, sizeBytes: -1 } }),
          () => fail({ ...baseFail, expectedConsecutiveFailures: -1 }),
          () => fail({ ...baseFail, consecutiveBackupFailures: -1 })
        ])
          await expect(bad()).rejects.toBeInstanceOf(z.ZodError);

        const badSessions = [
          createManagedDbSession({ dialect: 'oceanbase', datasource: 'main', nativeTx: {} }),
          createManagedDbSession({ dialect: 'mongo', datasource: 'log', nativeTx: {} })
        ];
        const badArchive = { ...nextArch, sizeBytes: -1 };
        try {
          for (const { session: tx } of badSessions) {
            for (const call of [
              () => repo.findArchiveCandidates({ statuses: [], tx }),
              () => findRun({ cursor: { lastActiveAt: new Date('invalid'), id: 'bad' }, tx }),
              () => findStop({ maxConsecutiveFailures: 0, tx }),
              () => commit({ ...baseCommit, sandboxId: '', archive: badArchive, tx }),
              () =>
                fail({
                  ...baseFail,
                  sandboxId: '',
                  instanceId: undefined,
                  consecutiveBackupFailures: -1,
                  tx
                })
            ])
              await expect(call()).rejects.toBeInstanceOf(DbConfigurationError);
          }
        } finally {
          await Promise.all(badSessions.map((s) => s.dispose()));
        }
      });
    }
  );
});

describe('SandboxInstanceRepository Mongo index upgrade', () => {
  it('preserves all 7 frozen legacy Mongo indexes in-place with zero errors or option drift', async () => {
    const harness = await createMongoTestHarness({
      collections: [sandboxInstanceMongoCollection]
    });
    try {
      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: sandboxInstanceMongoCollection,
        legacyIndexes: [
          { key: { provider: 1, sandboxId: 1 }, options: { unique: true } },
          { key: { sourceType: 1, sourceId: 1, userId: 1 }, options: { unique: true } },
          { key: { teamId: 1, status: 1 } },
          { key: { status: 1, lastActiveAt: 1 } },
          { key: { status: 1, 'operation.heartbeatAt': 1 } },
          {
            key: { 'storage.volumes.claimName': 1 },
            options: { name: 'fg_sandbox_inst_claim_name' }
          },
          { key: { lastActiveAt: -1, _id: -1 }, options: { name: 'fg_sandbox_inst_last_active' } }
        ]
      });
      // _id_ + 7 个冻结索引
      expect(liveIndexes).toHaveLength(8);
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [sandboxInstanceMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
