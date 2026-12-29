import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTestProLicense } from '../../../utils/instanceConfig';
import type { LoadTeamMemberMapFn } from '@fastgpt/service/core/plugin/secret/orchestration';

const mocks = vi.hoisted(() => ({
  getSystemToolDetail: vi.fn(),
  replaceResource: vi.fn(),
  deleteByResource: vi.fn(),
  addAuditLog: vi.fn(),
  withTeamLock: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: mocks.withTeamLock,
  withUserLock: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolDetail: mocks.getSystemToolDetail
    })
  }
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof DalContainerModule>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token.name === 'ResourcePermissionRepository') {
        return {
          replaceResource: mocks.replaceResource,
          deleteByResource: mocks.deleteByResource
        };
      }
      return actual.injectRepo(token);
    }
  };
});

import {
  createPluginToolSecret,
  deletePluginToolSecret,
  updatePluginToolSecret
} from '@fastgpt/service/core/plugin/secret/orchestration';

const sampleSecretSchema = {
  type: 'object',
  required: ['apiKey'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'API Key',
      isSecret: true
    }
  }
};

describe('PluginToolSecret orchestration hybrid mode (OceanBase + fallbackMongo)', () => {
  const teamId = createEntityId();
  const ownerTmbId = createEntityId();
  const collaboratorTmbId = createEntityId();
  const secretId = createEntityId();
  const pluginId = 'systemTool-dalle3/generate';
  const now = new Date('2026-12-22T00:00:00.000Z');
  const loadTeamMemberMap: LoadTeamMemberMapFn = async () =>
    new Map([[ownerTmbId, { name: 'Owner', avatar: '/avatar/owner.png' }]]);

  const secretRow = {
    _id: secretId,
    team_id: teamId,
    tmb_id: ownerTmbId,
    plugin_id: pluginId,
    source: 'system',
    name: 'Hybrid Key',
    description: null,
    secrets_val: { apiKey: 'cipher' },
    create_time: now,
    update_time: now
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setTestProLicense(true);
    mocks.getSystemToolDetail.mockResolvedValue({ secretSchema: sampleSecretSchema });
    mocks.replaceResource.mockResolvedValue(undefined);
    mocks.deleteByResource.mockResolvedValue(1);
    mocks.addAuditLog.mockResolvedValue(undefined);
    mocks.withTeamLock.mockImplementation(async (_teamId, fn) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );
  });

  afterEach(async () => {
    setTestProLicense(false);
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  const configureHybridRuntime = async ({
    writeError
  }: {
    writeError?: string;
  } = {}) => {
    const { db, queries } = createMockOceanBaseKysely((compiled) => {
      const lowered = compiled.sql.trim().toLowerCase();
      if (writeError !== undefined && /^(insert|update|delete)\b/.test(lowered)) {
        throw new Error(writeError);
      }
      if (lowered.startsWith('select') && lowered.includes('`plugin_tool_secrets`')) {
        return { rows: [secretRow] };
      }
      if (lowered.startsWith('insert') && lowered.includes('`plugin_tool_secrets`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      if (lowered.startsWith('update') && lowered.includes('`plugin_tool_secrets`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      if (lowered.startsWith('delete') && lowered.includes('`plugin_tool_secrets`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 1n };
      }
      return { rows: [] };
    });
    const transactionErrors: string[] = [];
    const obTxSpy = vi.fn<(params: Parameters<DbTransactionRunner>[0]) => void>();
    const obTxRunner: DbTransactionRunner = async (params) => {
      obTxSpy(params);
      try {
        return await params.execute(db);
      } catch (error) {
        transactionErrors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    };
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    const mongoTxSpy = vi.fn<(params: Parameters<DbTransactionRunner>[0]) => void>();
    const mongoTxRunner: DbTransactionRunner = async (params) => {
      mongoTxSpy(params);
      return mongoDeps.transactionRunner(params);
    };

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxRunner,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoTxRunner
      }
    });

    return { obTxSpy, mongoTxSpy, queries, transactionErrors };
  };

  it('creates a tool secret and its collaborators directly on OceanBase in hybrid mode', async () => {
    const { obTxSpy, mongoTxSpy, queries, transactionErrors } = await configureHybridRuntime();

    const created = await createPluginToolSecret({
      teamId,
      tmbId: ownerTmbId,
      toolId: pluginId,
      source: 'system',
      name: 'Hybrid Key',
      collaborators: [{ tmbId: collaboratorTmbId }],
      secretsVal: { apiKey: 'sk-hybrid-test' },
      loadTeamMemberMap
    });

    expect(created.name).toBe('Hybrid Key');
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(mongoTxSpy).not.toHaveBeenCalled();
    expect(transactionErrors).toEqual([]);
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('insert into `plugin_tool_secrets`'))
    ).toBe(true);
    expect(mocks.replaceResource).toHaveBeenCalledTimes(1);
    expect(mocks.replaceResource.mock.calls[0]?.[0]).toMatchObject({
      teamId,
      resourceType: 'toolSecret',
      tx: expect.objectContaining({ dialect: 'oceanbase' })
    });
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
  });

  it('updates and deletes tool secrets directly on OceanBase in hybrid mode', async () => {
    const { obTxSpy, mongoTxSpy, queries, transactionErrors } = await configureHybridRuntime();

    await updatePluginToolSecret({
      teamId,
      tmbId: ownerTmbId,
      id: secretId,
      name: 'Updated Hybrid Key',
      collaborators: [{ tmbId: collaboratorTmbId }],
      loadTeamMemberMap
    });
    await deletePluginToolSecret({ teamId, tmbId: ownerTmbId, id: secretId });

    expect(obTxSpy).toHaveBeenCalledTimes(2);
    for (const [options] of obTxSpy.mock.calls) {
      expect(options).not.toHaveProperty('timeoutScope', 'commit');
    }
    expect(mongoTxSpy).not.toHaveBeenCalled();
    expect(transactionErrors).toEqual([]);
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('update `plugin_tool_secrets`'))
    ).toBe(true);
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('delete from `plugin_tool_secrets`'))
    ).toBe(true);
    expect(mocks.replaceResource).toHaveBeenCalledTimes(1);
    expect(mocks.deleteByResource).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(2);
  });

  it('rolls back the OceanBase tool secret transaction when a collaborator write inside the callback fails', async () => {
    const { obTxSpy, mongoTxSpy, queries, transactionErrors } = await configureHybridRuntime();
    mocks.replaceResource.mockRejectedValueOnce(new Error('permission write failed'));

    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: ownerTmbId,
        toolId: pluginId,
        source: 'system',
        name: 'Rollback Key',
        collaborators: [{ tmbId: collaboratorTmbId }],
        secretsVal: { apiKey: 'sk-hybrid-test' },
        loadTeamMemberMap
      })
    ).rejects.toThrow('permission write failed');

    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(mongoTxSpy).not.toHaveBeenCalled();
    expect(transactionErrors).toEqual(['permission write failed']);
    expect(
      queries.some((query) => query.sql.toLowerCase().includes('insert into `plugin_tool_secrets`'))
    ).toBe(true);
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });
});
