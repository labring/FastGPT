import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import type { OpenApiRepository } from '@fastgpt/dal/db/repos/openApi/repo.type';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import {
  deleteOpenApiTag,
  listOpenApiTags
} from '@fastgpt/service/support/openapi/tag/orchestration';
import { openApiTagService } from '@fastgpt/service/support/openapi/tag/service';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { findOneOpenApiDoc } from '@test/utils/openApiFixture';

const { openApiRepoOverrides } = vi.hoisted(
  (): {
    openApiRepoOverrides: Partial<Pick<OpenApiRepository, 'unbindTagFromPersonalKeys'>>;
  } => ({ openApiRepoOverrides: {} })
);

// 验证真实 mongoSessionRun 与 bridgeClientSessionToDbSession 协作，取消全局 sessionRun mock。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OpenApiRepository',
    overrides: openApiRepoOverrides
  });
});

const { bridgeClientSessionToDbSession, mongoSessionRun } =
  await import('@fastgpt/service/common/mongo/sessionRun');

describe('OpenApiTagService (MongoDB integration, session bridge, and OceanBase routing)', () => {
  afterEach(async () => {
    resetDalRepoOverrides(openApiRepoOverrides);
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('bridges mongoSessionRun, routes Phase 1B OceanBase transactions, and rejects cross-dialect tx', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    // 1. 存量 mongoSessionRun + bridgeClientSessionToDbSession 贯通 OpenApiTagService 与 OpenApiRepoToken
    const created = await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session);
      const tag = await openApiTagService.createTag({
        teamId,
        tmbId,
        name: 'Bridged Tag',
        tx
      });
      await injectRepo(OpenApiRepoToken).create({
        data: {
          type: ApiKeyTypeEnum.personal,
          teamId,
          tmbId,
          apiKey: 'fastgpt-bridged-key',
          name: 'bridged key',
          tagIds: [tag._id]
        },
        tx
      });
      return tag;
    });

    const listed = await listOpenApiTags({ teamId, tmbId, withKeyCount: true });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.keyCount).toBe(1);

    // 2. 默认 MongoDB 模式下，deleteOpenApiTag 无外部 tx 时在编排层自动开启 { repos } 事务，解绑失败回滚
    openApiRepoOverrides.unbindTagFromPersonalKeys = async () => {
      throw new Error('simulated unbind failure');
    };
    try {
      await expect(
        deleteOpenApiTag({
          teamId,
          tmbId,
          tagId: created._id
        })
      ).rejects.toThrow('simulated unbind failure');
    } finally {
      resetDalRepoOverrides(openApiRepoOverrides);
    }

    // 回滚后标签与绑定均保留
    expect((await listOpenApiTags({ teamId, tmbId, withKeyCount: true }))[0]?.keyCount).toBe(1);

    // 显式传入 { dialect: 'mongo' } 事务的外部异常回滚同样生效
    await expect(
      runInTransaction(
        async (mongoTx) => {
          await deleteOpenApiTag({
            teamId,
            tmbId,
            tagId: created._id,
            tx: mongoTx
          });
          throw new Error('rollback delete & unbind');
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('rollback delete & unbind');

    expect((await listOpenApiTags({ teamId, tmbId, withKeyCount: true }))[0]?.keyCount).toBe(1);

    // 3. 活跃事务内并发/重复名映射为 CommonErrEnum.invalidParams，正常删除完成原子解绑
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiTagService.createTag({
            teamId,
            tmbId,
            name: ' bridged tag ',
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toBe(CommonErrEnum.invalidParams);

    await deleteOpenApiTag({
      teamId,
      tmbId,
      tagId: created._id
    });

    expect(await openApiTagService.listTags({ teamId, tmbId })).toEqual([]);
    const keyAfterDelete = await findOneOpenApiDoc({ name: 'bridged key' });
    expect(keyAfterDelete?.tagIds ?? []).toHaveLength(0);

    // 4. 切换至混合模式（主 oceanbase + 伴生 fallbackMongo）：Phase 1B 双引擎仓储自动路由 OceanBase 事务，外方言 Mongo tx fail-closed
    await closeDbRuntime();
    const mockOb = createMockOceanBaseKysely((query) =>
      query.sql.toLowerCase().startsWith('select')
        ? { rows: [] }
        : { rows: [], numAffectedRows: BigInt(1) }
    );
    const obTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: obTxSpy
    });
    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');

    openApiRepoOverrides.unbindTagFromPersonalKeys = async () => {
      throw new Error('simulated unbind failure');
    };
    try {
      await expect(
        deleteOpenApiTag({
          teamId,
          tmbId,
          tagId: created._id
        })
      ).rejects.toThrow('simulated unbind failure');
    } finally {
      resetDalRepoOverrides(openApiRepoOverrides);
    }
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(mockOb.queries.some((q) => q.sql.includes('openapi_tags'))).toBe(true);

    await expect(
      deleteOpenApiTag({
        teamId,
        tmbId,
        tagId: created._id
      })
    ).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(2);
    expect(mockOb.queries.some((q) => q.sql.includes('openapi_key_tags'))).toBe(true);

    // 混合模式下传入外方言 Mongo tx 给已接入 OceanBase 的 OpenApiTagService 与 OpenApiRepository 即使遇空输入/非法 ID 也必须 fail-closed
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiTagService.createTag({
            teamId,
            tmbId,
            name: 'Wrong Dialect',
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiTagService.validateTags({
            teamId,
            tmbId,
            tags: [],
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiTagService.getTagMap({
            teamId,
            tmbId,
            tagIds: [],
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toThrow(DbConfigurationError);
    const openApiRepo = injectRepo(OpenApiRepoToken);
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiRepo.countPersonalKeysByTagIds({
            teamId: 'bad',
            tmbId: 'bad',
            tagIds: [],
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(
        async (mongoTx) =>
          openApiRepo.unbindTagFromPersonalKeys({
            teamId: 'bad',
            tmbId: 'bad',
            tagId: 'bad',
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      )
    ).rejects.toThrow(DbConfigurationError);
    expect(obTxSpy).toHaveBeenCalledTimes(2);
  });
});
