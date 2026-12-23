import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countSystemInstanceConfigDocs,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';
import {
  countTeamAuditDocs,
  findOneTeamAuditDoc,
  findTeamAuditDocs
} from '@test/utils/teamAuditFixture';
import * as auditUtils from '@fastgpt/service/support/user/audit/util';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import {
  UpdateDomainConfigResponseSchema,
  type UpdateDomainConfigResponse
} from '@fastgpt/global/openapi/admin/system/instanceConfig/api';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';

vi.hoisted(() => vi.resetModules());
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.unmock('@fastgpt/service/support/user/audit/util');

const mocks = vi.hoisted(() => ({
  edition: 'pro' as 'pro' | 'community',
  teamId: '68ad85a7463006c963799a05',
  tmbId: '68ad85a7463006c963799a06',
  initSystemConfig: vi.fn(),
  syncSiteAvatarLifecycle: vi.fn(),
  copyForSiteReference: vi.fn(async ({ avatar }: { avatar: string }) => avatar)
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual);
});

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: async () => ({ userId: 'root', teamId: mocks.teamId, tmbId: mocks.tmbId })
}));
vi.mock('@/service/common/system', () => ({ initSystemConfig: mocks.initSystemConfig }));
vi.mock('@/service/common/system/syncSiteAvatarLifecycle', () => ({
  syncSiteAvatarLifecycle: mocks.syncSiteAvatarLifecycle
}));
vi.mock('@fastgpt/service/common/s3/sources/avatar', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getS3AvatarSource: () => ({
    copyForSiteReference: mocks.copyForSiteReference
  })
}));
vi.mock(
  '@fastgpt/service/common/system/systemInstanceConfig/controller',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getServiceEdition: () => mocks.edition
  })
);

import handler from '@/pages/api/admin/system/config/update';
import { getDomainConfigForAdmin } from '@fastgpt/service/common/system/systemInstanceConfig/controller';

const isUpdateDomainConfigResponse = (value: unknown): value is UpdateDomainConfigResponse =>
  UpdateDomainConfigResponseSchema.safeParse(value).success;

const createAuditSpy = () => vi.spyOn(auditUtils, 'addAuditLog');
let auditSpy: ReturnType<typeof createAuditSpy> | undefined;

const callUpdate = async (request: { body: unknown }): Promise<UpdateDomainConfigResponse> => {
  const activeAuditSpy = auditSpy;
  if (!activeAuditSpy) throw new Error('Audit spy is not initialized');
  const auditResultsBefore = activeAuditSpy.mock.results.length;
  try {
    const result: unknown = await Reflect.apply(handler, undefined, [request]);
    if (!isUpdateDomainConfigResponse(result)) {
      throw new Error('Unexpected updateDomainConfig response');
    }
    return result;
  } finally {
    // 等待 post-commit 异步审计落库，避免用例结束清理与在途写入交错污染后续用例计数。
    const pendingAudits: Promise<unknown>[] = [];
    for (const entry of activeAuditSpy.mock.results.slice(auditResultsBefore)) {
      const value: unknown = entry.value;
      if (value instanceof Promise) pendingAudits.push(value);
    }
    await Promise.allSettled(pendingAudits);
  }
};

describe('instance config update API', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    auditSpy = createAuditSpy();
    mocks.edition = 'pro';
    mocks.initSystemConfig.mockRejectedValue(new Error('Runtime apply unavailable'));
    mocks.syncSiteAvatarLifecycle.mockResolvedValue(undefined);
    mocks.copyForSiteReference.mockImplementation(async ({ avatar }: { avatar: string }) => avatar);
  });

  it('allows community admins to save and read Agent Sandbox while keeping secrets encrypted', async () => {
    mocks.edition = 'community';
    const proxySecret = 'community-proxy-secret-at-least-32-characters';
    const agentSandbox = {
      enabled: true,
      proxy: { wsUrl: 'wss://proxy.test', previewUrl: 'https://preview.test', secret: proxySecret },
      common: { cpuCount: 2, memoryMiB: 4096 },
      opensandbox: {
        baseUrl: 'https://sandbox.test',
        apiKey: 'community-provider-key',
        image: 'fastgpt-agent-sandbox:v0.5.0',
        volumeManagerUrl: 'https://volume.test',
        volumeManagerToken: 'vm-token',
        runtime: 'kubernetes',
        cpuOvercommitFactor: 2,
        memoryOvercommitFactor: 3
      }
    };
    const response = await callUpdate({
      body: {
        items: [{ domain: 'subservice', expectedRevision: 0, overrides: { agentSandbox } }]
      }
    });
    expect(response.results[0]).toMatchObject({ domain: 'subservice', revision: 1 });
    const config = await getDomainConfigForAdmin('subservice', 'community');
    expect(config.effectiveConfig.agentSandbox).toMatchObject({
      enabled: true,
      proxy: { wsUrl: 'wss://proxy.test', previewUrl: 'https://preview.test' },
      common: { cpuCount: 2, memoryMiB: 4096 },
      opensandbox: {
        baseUrl: 'https://sandbox.test',
        cpuOvercommitFactor: 2,
        memoryOvercommitFactor: 3
      }
    });
    for (const path of ['agentSandbox.proxy.secret', 'agentSandbox.opensandbox.apiKey']) {
      expect(config.effectiveConfig).toHaveProperty(path, { isSecret: true });
    }
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'subservice' });
    expect(stored?.overrides).toHaveProperty(
      'agentSandbox.proxy.secret.secret',
      expect.any(String)
    );
    for (const secret of [proxySecret, 'community-provider-key']) {
      expect(JSON.stringify(stored)).not.toContain(secret);
      expect(JSON.stringify(config)).not.toContain(secret);
      expect(JSON.stringify(response)).not.toContain(secret);
    }
  });

  it('returns the committed revision without waiting for reload or a post-commit read', async () => {
    let reads = 0;
    const reloadSpy = vi.fn();

    const response = await withSystemInstanceConfigRepoOverride({
      method: 'findByDomain',
      override: async (params, original) => {
        reads += 1;
        if (reads > 2) throw new Error('Post-commit read unavailable');
        return original(params);
      },
      run: () =>
        withSystemInstanceConfigRepoOverride({
          method: 'findAllScopes',
          override: async () => {
            reloadSpy();
            throw new Error('Snapshot reload unavailable');
          },
          run: () =>
            callUpdate({
              body: {
                items: [
                  { domain: 'site', expectedRevision: 0, overrides: { name: 'Committed name' } }
                ]
              }
            } as any)
        })
    });

    expect(response.results[0]).toMatchObject({
      domain: 'site',
      revision: 1,
      effectiveConfig: { name: 'Committed name' }
    });
    expect(reads).toBe(2);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(mocks.initSystemConfig).toHaveBeenCalledWith();
    expect(mocks.syncSiteAvatarLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        tx: expect.anything()
      })
    );
    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
      revision: 1,
      overrides: { name: 'Committed name' }
    });
    await vi.waitFor(async () => {
      const audit = await findOneTeamAuditDoc({
        event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG
      });
      expect(audit).toMatchObject({ metadata: { name: 'root' } });
      expect(String(audit?.teamId)).toBe(mocks.teamId);
      expect(String(audit?.tmbId)).toBe(mocks.tmbId);
    });
  });

  it('rolls back site config changes when avatar lifecycle sync fails inside the transaction', async () => {
    mocks.syncSiteAvatarLifecycle.mockRejectedValueOnce(new Error('TTL write failed'));

    await expect(
      callUpdate({
        body: {
          items: [
            {
              domain: 'site',
              expectedRevision: 0,
              overrides: { favicon: '/api/system/img/avatar/team/new.png' }
            }
          ]
        }
      } as any)
    ).rejects.toThrow('TTL write failed');

    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toBeNull();
    expect(mocks.initSystemConfig).not.toHaveBeenCalled();
  });

  it('routes the full SystemInstanceConfig + S3Ttl transaction group to OceanBase in hybrid runtime when only site.name changes', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 2,
      overrides: { name: 'Initial site name' }
    });

    const siteRow = {
      _id: '0123456789abcdef01234567',
      legacy_id: null,
      domain: 'site',
      schema_version: 1,
      revision: 2,
      overrides: { name: 'Initial site name' },
      overrides_json_type: 'OBJECT',
      explicit_default_paths: [],
      explicit_default_paths_json_type: 'ARRAY',
      updated_by: null,
      updated_by_json_type: null,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z')
    };
    const mockOb = createMockOceanBaseKysely(async (compiled) => {
      const lowered = compiled.sql.trim().toLowerCase();
      if (lowered.startsWith('select') && lowered.includes('`system_instance_configs`')) {
        return { rows: [siteRow] };
      }
      if (lowered.startsWith('update') && lowered.includes('`system_instance_configs`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      return { rows: [] };
    });
    const txSpy = spyOnRunInTransaction();
    await closeDbRuntime();
    try {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl:
          process.env.FASTGPT_TEST_OCEANBASE_URI ||
          'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        requireLegacyMongo: true,
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: async ({ execute }) => execute(mockOb.db)
      });

      const response = await callUpdate({
        body: {
          items: [{ domain: 'site', expectedRevision: 2, overrides: { name: 'Hybrid rename' } }]
        }
      });

      expect(response.results[0]).toMatchObject({
        domain: 'site',
        revision: 2,
        effectiveConfig: { name: 'Hybrid rename' }
      });
      expect(txSpy.calls).toHaveLength(1);
      expect(txSpy.calls[0]?.repos).toEqual([SystemInstanceConfigRepoToken, S3TtlRepoToken]);
      expect(txSpy.calls[0]?.callbackRan).toBe(true);
      expect(txSpy.calls[0]?.error).toBeUndefined();
      expect(txSpy.calls[0]?.options.timeoutScope).toBeUndefined();
      expect(txSpy.calls[0]?.options.writeDurability).toBe('majority');
      expect(mocks.syncSiteAvatarLifecycle).toHaveBeenCalledTimes(1);
      expect(mocks.initSystemConfig).toHaveBeenCalledTimes(1);
    } finally {
      txSpy.restore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
      revision: 2,
      overrides: { name: 'Initial site name' }
    });
  });

  it('rolls back the OceanBase SystemInstanceConfig + S3Ttl transaction in hybrid runtime when afterWrite fails', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 2,
      overrides: { name: 'Initial site name' }
    });

    const siteRow = {
      _id: '0123456789abcdef01234567',
      legacy_id: null,
      domain: 'site',
      schema_version: 1,
      revision: 2,
      overrides: { name: 'Initial site name' },
      overrides_json_type: 'OBJECT',
      explicit_default_paths: [],
      explicit_default_paths_json_type: 'ARRAY',
      updated_by: null,
      updated_by_json_type: null,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z')
    };
    const mockOb = createMockOceanBaseKysely((compiled) => {
      const lowered = compiled.sql.trim().toLowerCase();
      if (lowered.startsWith('select') && lowered.includes('`system_instance_configs`')) {
        return { rows: [siteRow] };
      }
      if (lowered.startsWith('update') && lowered.includes('`system_instance_configs`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      return { rows: [] };
    });
    const txSpy = spyOnRunInTransaction();
    await closeDbRuntime();
    try {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl:
          process.env.FASTGPT_TEST_OCEANBASE_URI ||
          'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        requireLegacyMongo: true,
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: async ({ execute }) => execute(mockOb.db)
      });
      mocks.syncSiteAvatarLifecycle.mockRejectedValueOnce(new Error('hybrid TTL write failed'));

      await expect(
        callUpdate({
          body: {
            items: [{ domain: 'site', expectedRevision: 2, overrides: { name: 'Hybrid rename' } }]
          }
        })
      ).rejects.toThrow('hybrid TTL write failed');

      expect(txSpy.calls).toHaveLength(1);
      expect(txSpy.calls[0]?.repos).toEqual([SystemInstanceConfigRepoToken, S3TtlRepoToken]);
      expect(txSpy.calls[0]?.callbackRan).toBe(true);
      expect(txSpy.calls[0]?.error).toBeInstanceOf(Error);
      expect(txSpy.calls[0]?.options.timeoutScope).toBeUndefined();
      expect(txSpy.calls[0]?.options.writeDurability).toBe('majority');
      expect(mocks.syncSiteAvatarLifecycle).toHaveBeenCalledTimes(1);
      expect(mocks.initSystemConfig).not.toHaveBeenCalled();
    } finally {
      txSpy.restore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
      revision: 2,
      overrides: { name: 'Initial site name' }
    });
  });

  it('awaits initSystemConfig before returning so immediate getInitData reads the refreshed snapshot', async () => {
    let releaseReload!: () => void;
    let reloaded = false;
    mocks.initSystemConfig.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseReload = () => {
            reloaded = true;
            resolve();
          };
        })
    );

    let finished = false;
    const pending = callUpdate({
      body: {
        items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'Refreshed name' } }]
      }
    } as any).then((res) => {
      finished = true;
      return res;
    });

    await vi.waitFor(() => expect(mocks.initSystemConfig).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(finished).toBe(false);

    releaseReload();
    const response = await pending;
    expect(reloaded).toBe(true);
    expect(response.results[0]).toMatchObject({
      domain: 'site',
      revision: 1,
      effectiveConfig: { name: 'Refreshed name' }
    });
  });

  it('rejects the ENV-only proEnv scope at the admin API boundary', async () => {
    await expect(
      callUpdate({
        body: {
          items: [{ domain: 'proEnv', expectedRevision: 0, overrides: { teamMode: 'multi' } }]
        }
      } as any)
    ).rejects.toBeInstanceOf(ApiRequestInputParseError);
    expect(await countSystemInstanceConfigDocs({ domain: 'proEnv' })).toBe(0);
    expect(mocks.initSystemConfig).not.toHaveBeenCalled();
  });

  it('does not start avatar cleanup when a stale revision rejects the save', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { favicon: '/api/system/img/avatar/team/current.png' },
      updatedBy: { actor: 'system' }
    });

    await expect(
      callUpdate({
        body: {
          items: [
            {
              domain: 'site',
              expectedRevision: 0,
              overrides: { favicon: '/api/system/img/avatar/team/new.png' }
            }
          ]
        }
      } as any)
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mocks.syncSiteAvatarLifecycle).not.toHaveBeenCalled();
    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
      revision: 1,
      overrides: { favicon: '/api/system/img/avatar/team/current.png' }
    });
    expect(
      await countTeamAuditDocs({ event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG })
    ).toBe(0);
  });

  it.each([{ favicon: 7 }, { navbarItems: 'invalid' }, { navbarItems: [null] }])(
    'rejects malformed site avatar values before preprocessing: %j',
    async (overrides) => {
      await expect(
        callUpdate({
          body: {
            items: [{ domain: 'site', expectedRevision: 0, overrides }]
          }
        } as any)
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);

      expect(mocks.copyForSiteReference).not.toHaveBeenCalled();
      expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toBeNull();
    }
  );

  it('copies a newly referenced site avatar and saves the independent object URL', async () => {
    const previousAvatar = '/api/system/img/avatar/team/current.png';
    const nextAvatar = '/api/system/img/avatar/team/next.png';
    const copiedAvatar = '/api/system/img/avatar/site/file/copied-next.png';
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { favicon: previousAvatar },
      updatedBy: { actor: 'system' }
    });
    mocks.copyForSiteReference.mockResolvedValueOnce(copiedAvatar);

    const response = await callUpdate({
      body: {
        items: [
          {
            domain: 'site',
            expectedRevision: 1,
            overrides: { favicon: nextAvatar }
          }
        ]
      }
    } as any);

    expect(mocks.copyForSiteReference).toHaveBeenCalledWith({ avatar: nextAvatar });
    expect(response.results[0].overrides.favicon).toBe(copiedAvatar);
    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
      revision: 2,
      overrides: { favicon: copiedAvatar }
    });
    await vi.waitFor(async () => {
      expect(
        await countTeamAuditDocs({
          event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG
        })
      ).toBe(1);
    });
  });

  it('omits secrets from save responses while preserving, replacing and clearing them', async () => {
    const overrides = { documentParse: { customPdf: { key: 'private-key' } } };
    const first = await callUpdate({
      body: { items: [{ domain: 'providers', expectedRevision: 0, overrides }] }
    } as any);
    const firstResult = first.results[0];
    expect(firstResult.overrides).toHaveProperty('documentParse.customPdf.key', { isSecret: true });
    expect(firstResult.effectiveConfig).toHaveProperty('documentParse.customPdf.key', {
      isSecret: true
    });
    expect(firstResult).not.toHaveProperty('secretKeys');
    expect(firstResult).not.toHaveProperty('configuredSecretKeys');
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
    const storedOverrides = stored?.overrides as
      | { documentParse?: { customPdf?: { key?: { secret: string } } } }
      | undefined;
    const firstCipher = storedOverrides?.documentParse?.customPdf?.key;
    expect(firstCipher).toEqual({ secret: expect.any(String) });
    expect(JSON.stringify(firstResult)).not.toContain('private-key');
    expect(JSON.stringify(firstResult)).not.toContain(firstCipher?.secret ?? '');
    expect(JSON.stringify(firstResult)).not.toContain('******');

    const second = await callUpdate({
      body: {
        items: [{ domain: 'providers', expectedRevision: 1, overrides: firstResult.overrides }]
      }
    } as any);
    expect(second.results[0].revision).toBe(2);
    expect(
      (await findOneSystemInstanceConfigDoc({ domain: 'providers' }))?.overrides
    ).toMatchObject({ documentParse: { customPdf: { key: firstCipher } } });

    const replaced = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 2,
            overrides: { documentParse: { customPdf: { key: '******' } } }
          }
        ]
      }
    } as any);
    expect(replaced.results[0].effectiveConfig).toHaveProperty('documentParse.customPdf.key', {
      isSecret: true
    });
    expect(JSON.stringify(replaced)).not.toContain('******');

    const cleared = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 3,
            overrides: { documentParse: { customPdf: { key: '' } } }
          }
        ]
      }
    } as any);
    expect(cleared.results[0].effectiveConfig).toHaveProperty('documentParse.customPdf.key', '');
    expect(
      (await findOneSystemInstanceConfigDoc({ domain: 'providers' }))?.overrides
    ).not.toHaveProperty('documentParse.customPdf.key');

    await vi.waitFor(async () => {
      const auditLogs = await findTeamAuditDocs({
        event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG
      });
      expect(auditLogs).toHaveLength(4);
      for (const audit of auditLogs) {
        expect(String(audit.teamId)).toBe(mocks.teamId);
        expect(String(audit.tmbId)).toBe(mocks.tmbId);
        expect(audit.metadata).toEqual({ name: 'root', domains: ['providers'] });
      }
      expect(JSON.stringify(auditLogs)).not.toContain('private-key');
      expect(JSON.stringify(auditLogs)).not.toContain(firstCipher?.secret ?? '');
    });
  });

  it.each([
    { isSecret: false },
    { isSecret: 'true' },
    { isSecret: true, secret: 'client-cipher' },
    { isSecret: true, extra: 'unexpected' },
    { secret: 'client-cipher' }
  ])('rejects malformed preservation markers without writing configuration: %j', async (key) => {
    await expect(
      callUpdate({
        body: {
          items: [
            {
              domain: 'providers',
              expectedRevision: 0,
              overrides: { documentParse: { customPdf: { key } } }
            }
          ]
        }
      })
    ).rejects.toBeInstanceOf(ApiRequestInputParseError);
    expect(await countSystemInstanceConfigDocs({ domain: 'providers' })).toBe(0);
  });

  it('accepts a preservation marker for an unconfigured secret without storing the marker', async () => {
    const result = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 0,
            overrides: { documentParse: { customPdf: { key: { isSecret: true } } } }
          }
        ]
      }
    });
    expect(result.results[0].effectiveConfig).toHaveProperty('documentParse.customPdf.key', '');
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
    expect(stored?.overrides).not.toHaveProperty('documentParse.customPdf.key');
    expect(stored?.explicitDefaultPaths ?? []).not.toContain('documentParse.customPdf.key');
  });

  it('returns the committed config when audit writing fails', async () => {
    const auditSpy = vi
      .spyOn(auditUtils, 'addAuditLog')
      .mockRejectedValueOnce(new Error('audit failed'));

    const response = await callUpdate({
      body: {
        items: [{ domain: 'auth', expectedRevision: 0, overrides: { passwordExpiredMonth: 2 } }]
      }
    } as any);

    expect(response.results[0]).toMatchObject({ domain: 'auth', revision: 1 });
    expect(await findOneSystemInstanceConfigDoc({ domain: 'auth' })).toMatchObject({
      revision: 1,
      overrides: { passwordExpiredMonth: 2 }
    });
    expect(auditSpy).toHaveBeenCalledOnce();
    expect(
      await countTeamAuditDocs({ event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG })
    ).toBe(0);
  });

  it.each([{ name: 'Custom brand' }, { favicon: '/api/system/img/avatar/custom-logo.png' }])(
    'rejects community site branding changes before writing or copying images: %j',
    async (overrides) => {
      mocks.edition = 'community';
      await expect(
        callUpdate({
          body: { items: [{ domain: 'site', expectedRevision: 0, overrides }] }
        } as any)
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(await countSystemInstanceConfigDocs({ domain: 'site' })).toBe(0);
      expect(mocks.copyForSiteReference).not.toHaveBeenCalled();
      expect(mocks.initSystemConfig).not.toHaveBeenCalled();
      expect(mocks.syncSiteAvatarLifecycle).not.toHaveBeenCalled();
    }
  );

  it.each([
    { enableTeamPluginUpload: true },
    { enableTeamModel: true },
    { showDatasetFeishu: false },
    { showPublishWechat: false },
    { hideChatCopyrightSetting: true }
  ])('rejects community feature switch overrides before writing: %j', async (overrides) => {
    mocks.edition = 'community';
    await expect(
      callUpdate({
        body: { items: [{ domain: 'feature', expectedRevision: 0, overrides }] }
      } as any)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await countSystemInstanceConfigDocs({ domain: 'feature' })).toBe(0);
    expect(mocks.initSystemConfig).not.toHaveBeenCalled();
  });

  it('allows community fields, filters the response and rejects Pro fields before writing', async () => {
    mocks.edition = 'community';
    const response = await callUpdate({
      body: {
        items: [{ domain: 'auth', expectedRevision: 0, overrides: { openApiKeyMaxCount: 200 } }]
      }
    } as any);
    expect(response.results[0].effectiveConfig).toMatchObject({ openApiKeyMaxCount: 200 });
    expect(response.results[0].effectiveConfig).not.toHaveProperty('passwordExpiredMonth');
    expect(response.results[0].effectiveConfig).not.toHaveProperty('loginProviders.email');

    await expect(
      callUpdate({
        body: {
          items: [
            {
              domain: 'auth',
              expectedRevision: 1,
              overrides: { loginProviders: { email: { register: true } } }
            }
          ]
        }
      } as any)
    ).rejects.toThrow('Edition boundary violation');
    expect((await findOneSystemInstanceConfigDoc({ domain: 'auth' }))?.revision).toBe(1);
    await vi.waitFor(async () => {
      expect(
        await countTeamAuditDocs({
          event: AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG
        })
      ).toBe(1);
    });
  });

  it('rejects community account/login strategy changes before writing', async () => {
    mocks.edition = 'community';
    for (const [domain, overrides] of [
      ['auth', { passwordExpiredMonth: 3 }],
      ['security', { passwordLoginMinuteLimitCount: 20 }],
      ['security', { maxLoginSession: 20 }]
    ] as const) {
      await expect(
        callUpdate({ body: { items: [{ domain, expectedRevision: 0, overrides }] } })
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(await countSystemInstanceConfigDocs({})).toBe(0);
    expect(mocks.initSystemConfig).not.toHaveBeenCalled();
  });

  it.each(['single', 'multi', 'sync'])(
    'rejects retired teamMode=%s before any database or avatar write',
    async (teamMode) => {
      await expect(
        callUpdate({
          body: {
            items: [
              { domain: 'auth', expectedRevision: 0, overrides: { teamMode } },
              {
                domain: 'site',
                expectedRevision: 0,
                overrides: { favicon: '/api/system/img/avatar/team/new.png' }
              }
            ]
          }
        } as any)
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('TEAM_MODE') });
      expect(mocks.copyForSiteReference).not.toHaveBeenCalled();
      expect(await countSystemInstanceConfigDocs({})).toBe(0);
    }
  );

  it.each([
    {
      name: 'auth.loginProviders.sms.register',
      domain: 'auth' as const,
      overrides: { loginProviders: { sms: { register: { zh: 'LEGACY_REG' } } } }
    },
    {
      name: 'performance.dataset.parseMaxProcess',
      domain: 'performance' as const,
      overrides: { dataset: { parseMaxProcess: 3 } }
    }
  ])(
    'rejects read-only deprecated $name in multi-domain batch before avatar copy or DB write',
    async ({ domain, overrides }) => {
      await expect(
        callUpdate({
          body: {
            items: [
              { domain, expectedRevision: 0, overrides },
              {
                domain: 'site',
                expectedRevision: 0,
                overrides: { favicon: '/api/system/img/avatar/team/new.png' }
              }
            ]
          }
        } as any)
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
      expect(mocks.copyForSiteReference).not.toHaveBeenCalled();
      expect(await countSystemInstanceConfigDocs({})).toBe(0);
    }
  );

  it('copies a newly uploaded auth.sso.icon and triggers avatar lifecycle sync', async () => {
    const uploadedIcon = '/api/system/img/avatar/team/sso-uploaded.png';
    const copiedIcon = '/api/system/img/avatar/site/file/sso-copied.png';
    mocks.copyForSiteReference.mockResolvedValueOnce(copiedIcon);

    const response = await callUpdate({
      body: {
        items: [
          {
            domain: 'auth',
            expectedRevision: 0,
            overrides: { sso: { icon: uploadedIcon } }
          }
        ]
      }
    } as any);

    expect(mocks.copyForSiteReference).toHaveBeenCalledWith({ avatar: uploadedIcon });
    expect(response.results[0].overrides).toMatchObject({ sso: { icon: copiedIcon } });
    expect(mocks.syncSiteAvatarLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        next: expect.objectContaining({
          sso: expect.objectContaining({ icon: copiedIcon })
        })
      })
    );
  });

  it.each(['documentMaxProcess', 'documentChunkMaxProcess'])(
    'rejects %s above 100 and accepts 100',
    async (field) => {
      const saveConcurrency = (value: number) =>
        callUpdate({
          body: {
            items: [
              {
                domain: 'performance',
                expectedRevision: 0,
                overrides: { dataset: { [field]: value } }
              }
            ]
          }
        });

      await expect(saveConcurrency(101)).rejects.toMatchObject({
        name: 'ApiRequestInputParseError',
        cause: {
          issues: [
            expect.objectContaining({
              code: 'too_big',
              maximum: 100,
              path: ['performance', 'dataset', field]
            })
          ]
        }
      });
      await expect(saveConcurrency(100)).resolves.toMatchObject({
        results: [{ revision: 1, effectiveConfig: { dataset: { [field]: 100 } } }]
      });
    }
  );

  it('persists performance tracking retentionHours directly without modifying log TTL indexes', async () => {
    const updated = await callUpdate({
      body: {
        items: [
          {
            domain: 'performance',
            expectedRevision: 0,
            overrides: { chat: { maxQpm: 3000 }, tracking: { retentionHours: 48 } }
          }
        ]
      }
    } as any);

    expect(updated.results[0].revision).toBe(1);
    expect(mocks.initSystemConfig).toHaveBeenLastCalledWith();
    expect(await findOneSystemInstanceConfigDoc({ domain: 'performance' })).toMatchObject({
      revision: 1,
      overrides: { chat: { maxQpm: 3000 }, tracking: { retentionHours: 48 } }
    });
  });

  it('requires explicitly replacing or clearing stored document parse credentials when their target URL changes', async () => {
    // 1. 初始保存三类可配置地址及对应密钥
    const init = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 0,
            overrides: {
              documentParse: {
                provider: 'somark',
                customPdf: {
                  somarkBaseUrl: 'https://somark.ai/api/v1',
                  somarkApiKey: 'sk-somark-global',
                  url: 'https://custom-a.example.com/v2/parse/file',
                  key: 'sk-custom-a'
                },
                sangfor: {
                  url: 'https://sangfor-a.example.com/parse',
                  key: 'sk-sangfor-a'
                }
              }
            }
          }
        ]
      }
    } as any);
    expect(init.results[0].revision).toBe(1);

    // 2. 地址未实质变化（含尾斜杠归一化）且保留旧密钥时允许保存其他字段
    const sameEndpoint = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 1,
            overrides: {
              documentParse: {
                customPdf: {
                  somarkBaseUrl: 'https://somark.ai/api/v1/',
                  somarkApiKey: { isSecret: true },
                  timeoutSeconds: 900
                }
              }
            }
          }
        ]
      }
    } as any);
    expect(sameEndpoint.results[0].revision).toBe(2);

    // 3. 分别修改 SoMark / 自建 / 深信服地址但保留旧密钥标记（或省略密钥）时，全部拒绝且不写库
    for (const [overrides, expectedPath] of [
      [
        {
          documentParse: {
            customPdf: {
              somarkBaseUrl: 'https://somark.cn/api/v1',
              somarkApiKey: { isSecret: true }
            }
          }
        },
        ['providers', 'documentParse', 'customPdf', 'somarkApiKey']
      ],
      [
        {
          documentParse: {
            customPdf: {
              url: 'https://custom-b.example.com/v2/parse/file',
              key: { isSecret: true }
            }
          }
        },
        ['providers', 'documentParse', 'customPdf', 'key']
      ],
      [
        {
          documentParse: {
            sangfor: {
              url: 'https://sangfor-b.example.com/parse'
            }
          }
        },
        ['providers', 'documentParse', 'sangfor', 'key']
      ]
    ] as const) {
      await expect(
        callUpdate({
          body: {
            items: [{ domain: 'providers', expectedRevision: 2, overrides }]
          }
        } as any)
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(ApiRequestInputParseError);
        const issues = (error as ApiRequestInputParseError).cause.issues;
        expect(issues[0]?.path).toEqual(expectedPath);
        return true;
      });
    }
    expect((await findOneSystemInstanceConfigDoc({ domain: 'providers' }))?.revision).toBe(2);

    // 4. 改地址同时显式替换或清空对应密钥时允许保存
    const updated = await callUpdate({
      body: {
        items: [
          {
            domain: 'providers',
            expectedRevision: 2,
            overrides: {
              documentParse: {
                customPdf: {
                  somarkBaseUrl: 'https://somark.cn/api/v1',
                  somarkApiKey: 'sk-somark-cn',
                  url: 'https://custom-b.example.com/v2/parse/file',
                  key: ''
                },
                sangfor: {
                  url: 'https://sangfor-b.example.com/parse',
                  key: 'sk-sangfor-b'
                }
              }
            }
          }
        ]
      }
    } as any);
    expect(updated.results[0].revision).toBe(3);
  });

  it('preserves existing non-default retentionHours and revision when invalid retentionHours values are submitted', async () => {
    const initial = await callUpdate({
      body: {
        items: [
          {
            domain: 'performance',
            expectedRevision: 0,
            overrides: { tracking: { retentionHours: 48 } }
          }
        ]
      }
    });
    expect(initial.results[0].revision).toBe(1);

    for (const invalid of ['48', null, 0, 1440, 1.5]) {
      await expect(
        callUpdate({
          body: {
            items: [
              {
                domain: 'performance',
                expectedRevision: 1,
                overrides: { tracking: { retentionHours: invalid } }
              }
            ]
          }
        })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
    }

    expect(await findOneSystemInstanceConfigDoc({ domain: 'performance' })).toMatchObject({
      revision: 1,
      overrides: { tracking: { retentionHours: 48 } }
    });
  });

  it.each([
    { legacyHours: 0, clampedHours: 1 },
    { legacyHours: 1440, clampedHours: 1000 }
  ])(
    'clamps untouched legacy retentionHours=$legacyHours to $clampedHours on partial performance save while rejecting explicit out-of-range submits',
    async ({ legacyHours, clampedHours }) => {
      // 模拟升级前库中可能残留的越界旧值（如 0 或 1440）。
      await getSystemInstanceConfigCollection().insertOne({
        domain: 'performance',
        schemaVersion: 1,
        revision: 3,
        overrides: { tracking: { retentionHours: legacyHours } },
        updatedAt: new Date()
      });

      // 未显式提交 retentionHours 时保存同域其他字段不被历史越界值阻断，合并前自动就近收口。
      const saved = await callUpdate({
        body: {
          items: [
            {
              domain: 'performance',
              expectedRevision: 3,
              overrides: { chat: { maxQpm: 2500 } }
            }
          ]
        }
      });

      expect(saved.results[0].revision).toBe(4);
      expect(saved.results[0].effectiveConfig).toMatchObject({
        chat: { maxQpm: 2500 },
        tracking: { retentionHours: clampedHours }
      });

      // 显式提交越界值仍由严格 Schema 拒绝，且不改动已提交的 revision 与保留时长。
      await expect(
        callUpdate({
          body: {
            items: [
              {
                domain: 'performance',
                expectedRevision: 4,
                overrides: { tracking: { retentionHours: legacyHours } }
              }
            ]
          }
        })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
      expect(await findOneSystemInstanceConfigDoc({ domain: 'performance' })).toMatchObject({
        revision: 4,
        overrides: { chat: { maxQpm: 2500 }, tracking: { retentionHours: clampedHours } }
      });
    }
  );
});
