import { createPool } from 'mysql2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { buildWorkerIsolatedDatabaseName } from '@fastgpt/dal/testing';
import type { RequestProfilePayload } from '@fastgpt/service/common/profiling';

const liveOceanBaseUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const requireLiveOceanBase = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';
const describeLiveOceanBase = describe.skipIf(
  !requireLiveOceanBase && liveOceanBaseUri.length === 0
);

const withDatabaseNameInUrl = (rawUri: string, dbName: string): string => {
  const parsed = new URL(rawUri);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
};

describeLiveOceanBase(
  'OceanBase dual-engine Request Profiling & OTel DB metrics (live SeekDB)',
  () => {
    let infoMock: ReturnType<typeof vi.fn>;
    let warnMock: ReturnType<typeof vi.fn>;
    let errorMock: ReturnType<typeof vi.fn>;
    let histogramRecordMock: ReturnType<typeof vi.fn>;
    let counterAddMock: ReturnType<typeof vi.fn>;

    // 全局 setup 阶段已提前加载 dalRuntime/profiling 并配置了 mongo runtime；
    // 先关闭旧 runtime 并重置模块表，再注入 logger 与 OTel mock，保证整条 OceanBase 链路走被观测实现。
    beforeEach(async () => {
      await closeDbRuntime();
      vi.resetModules();

      infoMock = vi.fn();
      warnMock = vi.fn();
      errorMock = vi.fn();
      histogramRecordMock = vi.fn();
      counterAddMock = vi.fn();

      vi.doMock('@fastgpt/service/common/logger', () => ({
        getLogger: () => ({
          debug: vi.fn(),
          info: infoMock,
          warn: warnMock,
          error: errorMock
        }),
        LogCategories: {
          INFRA: {
            MONGO: ['infra', 'mongo'],
            OCEANBASE: ['infra', 'oceanbase']
          },
          REQUEST: {
            PROFILE: ['request', 'profile']
          }
        }
      }));

      vi.doMock('@fastgpt-sdk/otel/metrics', () => ({
        getMeter: () => ({
          createHistogram: () => ({ record: histogramRecordMock }),
          createCounter: () => ({ add: counterAddMock })
        })
      }));
    });

    afterEach(async () => {
      const { closeDbRuntime: closeCurrentDbRuntime } = await import('@fastgpt/dal/db/runtime');
      await closeCurrentDbRuntime();
      await closeDbRuntime();
      vi.doUnmock('@fastgpt/service/common/logger');
      vi.doUnmock('@fastgpt-sdk/otel/metrics');
      vi.resetModules();
    });

    if (requireLiveOceanBase && liveOceanBaseUri.length === 0) {
      it('fails closed when FASTGPT_TEST_REQUIRED_OCEANBASE=1 without FASTGPT_TEST_OCEANBASE_URI', () => {
        throw new DbConfigurationError(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
        );
      });
      return;
    }

    it('captures real OceanBase primary & read-replica queries in RequestProfilePayload.db and OTel DB metrics', async () => {
      const mainDbName = buildWorkerIsolatedDatabaseName('fg_wp22_prof_main');
      const readDbName = buildWorkerIsolatedDatabaseName('fg_wp22_prof_ro');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();

      for (const dbName of [mainDbName, readDbName]) {
        await adminPool.query(
          `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
        );
        const dbPool = createPool({
          uri: withDatabaseNameInUrl(liveOceanBaseUri, dbName),
          connectionLimit: 1
        }).promise();
        try {
          for (const ddl of coreOceanBaseDdls) {
            await dbPool.query(ddl);
          }
        } finally {
          await dbPool.end();
        }
      }

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, mainDbName);
      const mainReadUrl = withDatabaseNameInUrl(liveOceanBaseUri, readDbName);

      const [
        { configureDalRuntime },
        { withRequestProfile, RequestProfilePayloadSchema },
        { injectRepo },
        { AppRegistrationRepoToken },
        { closeDbRuntime: closeCurrentDbRuntime }
      ] = await Promise.all([
        import('@fastgpt/service/common/db/dalRuntime'),
        import('@fastgpt/service/common/profiling'),
        import('@fastgpt/dal/db/container'),
        import('@fastgpt/dal/db/repos/appRegistration/repo'),
        import('@fastgpt/dal/db/runtime')
      ]);

      try {
        configureDalRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          mainReadUrl
        });

        infoMock.mockClear();
        histogramRecordMock.mockClear();
        counterAddMock.mockClear();

        const repo = injectRepo(AppRegistrationRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        await withRequestProfile({ kind: 'POST /api/live-ob-profile' }, async () => {
          const created = await repo.create({ data: { teamId, tmbId, appId } });
          await repo.findById({ id: created._id, teamId, useReadReplica: false });
          await repo.findById({ id: created._id, teamId, useReadReplica: true });
        });

        const profileCall = infoMock.mock.calls
          .map(([msg]) => String(msg))
          .findLast((msg) => msg.startsWith('Request profile '));
        expect(profileCall).toBeDefined();

        const rawJson = profileCall!
          .replace(/^Request profile /, '')
          .replaceAll('{{', '{')
          .replaceAll('}}', '}');
        const payload: RequestProfilePayload = RequestProfilePayloadSchema.parse(
          JSON.parse(rawJson)
        );

        expect(payload.ok).toBe(true);
        expect(payload.mongo).toEqual({ ops: 0, ms: 0, top: {} });
        expect(payload.db.ops).toBe(3);
        expect(payload.db.top).toEqual({ app_registrations: 3 });
        expect(payload.db.dialects).toEqual({
          oceanbase: { ops: 3, ms: expect.any(Number) }
        });

        // OTel DB 耗时与计数指标准确区分 primary 与 read_replica 池角色
        expect(counterAddMock).toHaveBeenCalledWith(1, {
          dialect: 'oceanbase',
          datasource: 'main',
          operation: 'insert',
          outcome: 'success',
          pool_role: 'primary'
        });
        expect(counterAddMock).toHaveBeenCalledWith(1, {
          dialect: 'oceanbase',
          datasource: 'main',
          operation: 'select',
          outcome: 'success',
          pool_role: 'primary'
        });
        expect(counterAddMock).toHaveBeenCalledWith(1, {
          dialect: 'oceanbase',
          datasource: 'main',
          operation: 'select',
          outcome: 'success',
          pool_role: 'read_replica'
        });
        expect(histogramRecordMock).toHaveBeenCalledWith(expect.any(Number), {
          dialect: 'oceanbase',
          datasource: 'main',
          operation: 'select',
          outcome: 'success',
          pool_role: 'read_replica'
        });
      } finally {
        await closeCurrentDbRuntime();
        for (const dbName of [mainDbName, readDbName]) {
          await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        }
        await adminPool.end().catch(() => undefined);
      }
    }, 25_000);
  }
);
