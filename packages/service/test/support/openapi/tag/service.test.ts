import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { MongoOpenApi } from '@fastgpt/service/support/openapi/schema';
import {
  countPersonalOpenApiKeysByTagIds,
  unbindTagFromPersonalOpenApis
} from '@fastgpt/service/support/openapi/service';
import {
  deleteOpenApiTag,
  listOpenApiTags
} from '@fastgpt/service/support/openapi/tag/orchestration';
import { openApiTagService } from '@fastgpt/service/support/openapi/tag/service';

// 验证真实 mongoSessionRun 与 bridgeClientSessionToDbSession 协作，取消全局 sessionRun mock。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const { bridgeClientSessionToDbSession, mongoSessionRun } =
  await import('@fastgpt/service/common/mongo/sessionRun');

describe('OpenApiTagService (MongoDB integration & session bridge)', () => {
  afterEach(async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('bridges mongoSessionRun via bridgeClientSessionToDbSession and handles mixed OceanBase mode', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    // 1. 存量 mongoSessionRun + bridgeClientSessionToDbSession 贯通 OpenApiTagService 与 MongoOpenApi
    const created = await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session);
      const tag = await openApiTagService.createTag({
        teamId,
        tmbId,
        name: 'Bridged Tag',
        tx
      });
      await MongoOpenApi.create(
        [
          {
            type: ApiKeyTypeEnum.personal,
            teamId,
            tmbId,
            apiKey: 'fastgpt-bridged-key',
            name: 'bridged key',
            tagIds: [tag._id]
          }
        ],
        { session }
      );
      return tag;
    });

    const listed = await listOpenApiTags({ teamId, tmbId, withKeyCount: true });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.keyCount).toBe(1);

    // 2. 切换至混合模式（主 oceanbase + 伴生 fallbackMongo），验证默认无 tx 时编排层自动开启 { dialect: 'mongo' } 事务，解绑失败回滚且不触发 OB runner
    await closeDbRuntime();
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [], numAffectedRows: BigInt(1) }));
    const obTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: obTxSpy
    });
    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');

    const unbindSpy = vi
      .spyOn(MongoOpenApi, 'updateMany')
      .mockRejectedValueOnce(new Error('simulated unbind failure'));
    await expect(
      deleteOpenApiTag({
        teamId,
        tmbId,
        tagId: created._id
      })
    ).rejects.toThrow('simulated unbind failure');
    unbindSpy.mockRestore();
    expect(obTxSpy).not.toHaveBeenCalled();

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

    // 3. 混合模式下传入 OceanBase tx 给 OpenApiTagService 与协作函数即使遇空输入/非法 ID 也必须 fail-closed
    await expect(
      runInTransaction(async (obTx) =>
        openApiTagService.createTag({
          teamId,
          tmbId,
          name: 'Wrong Dialect',
          tx: obTx
        })
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(async (obTx) =>
        openApiTagService.validateTags({
          teamId,
          tmbId,
          tags: [],
          tx: obTx
        })
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(async (obTx) =>
        openApiTagService.getTagMap({
          teamId,
          tmbId,
          tagIds: [],
          tx: obTx
        })
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(async (obTx) =>
        countPersonalOpenApiKeysByTagIds({
          teamId: 'bad',
          tmbId: 'bad',
          tagIds: [],
          tx: obTx
        })
      )
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      runInTransaction(async (obTx) =>
        unbindTagFromPersonalOpenApis({
          teamId: 'bad',
          tmbId: 'bad',
          tagId: 'bad',
          tx: obTx
        })
      )
    ).rejects.toThrow(DbConfigurationError);
    expect(obTxSpy).toHaveBeenCalledTimes(5);

    // 4. 活跃事务内并发/重复名映射为 CommonErrEnum.invalidParams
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
    expect(obTxSpy).toHaveBeenCalledTimes(5);

    expect(await openApiTagService.listTags({ teamId, tmbId })).toEqual([]);
    const keyAfterDelete = await MongoOpenApi.findOne({ name: 'bridged key' }).lean();
    expect(keyAfterDelete?.tagIds ?? []).toHaveLength(0);
  });
});
