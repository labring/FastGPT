import {
  HYBRID_AUTH_OCEANBASE_TABLES,
  restoreMongoRuntime,
  selectCoreOceanBaseDdls,
  withHybridOceanBaseMongoRuntime as withBaseHybridOceanBaseMongoRuntime,
  type SeededPermissionRow
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { vi } from 'vitest';
import type { TmpDataDTO } from '@fastgpt/dal/db/repos/tmpData/repo.type';
import { closeDbRuntime, getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import { createOceanBaseTestHarness, type OceanBaseTestHarness } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  TmpDataExpireTime,
  type TmpDataMetadata,
  type TmpDataType,
  type TmpDataWithMetadataEnum
} from '@fastgpt/global/support/tmpData/constants';
import type { TmpDataSchema } from '@fastgpt/global/support/tmpData/type';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import * as tmpDataController from '@fastgpt/service/support/tmpData/controller';

const HYBRID_S3_TMP_TABLES = ['s3_ttls', 'tmp_datas', ...HYBRID_AUTH_OCEANBASE_TABLES] as const;
const hybridS3TmpDdls = selectCoreOceanBaseDdls(HYBRID_S3_TMP_TABLES);

/**
 * 为 App 混合模式（OceanBase + legacy Mongo）S3-TTL 边界测试创建共享运行时夹具。
 *
 * - 设置 `FASTGPT_TEST_OCEANBASE_URI` 时，在 SeekDB 同时建 `s3_ttls` 与 `tmp_datas` 并直连真实表；
 * - 未设置 URI（默认 CI）时，保留真实 `runInTransaction` 跨方言拒绝语义，仅以内存桩隔离 `tmp_datas` 缓存读写路径。
 */
export const createHybridS3TtlRuntime = () => {
  let sharedObHarness: OceanBaseTestHarness | undefined;
  let sharedObUrl: string | undefined;

  const setup = async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) return;
    sharedObHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...HYBRID_S3_TMP_TABLES],
      ddls: hybridS3TmpDdls
    });
    const row = await sharedObHarness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const parsedUrl = new URL(obUri);
    parsedUrl.pathname = `/${row.db}`;
    sharedObUrl = parsedUrl.toString();
    await restoreMongoRuntime();
  };

  const resetAfterEach = async () => {
    if (getConfiguredDbRuntime()?.dialect !== 'mongo') {
      await restoreMongoRuntime();
    }
  };

  const teardown = async () => {
    await closeDbRuntime();
    await sharedObHarness?.close();
    sharedObHarness = undefined;
    sharedObUrl = undefined;
    configureDalRuntime({ dialect: 'mongo' });
  };

  const withHybridOceanBaseMongoRuntime = async (
    fn: () => Promise<void>,
    options?: {
      authTeamId?: string;
      seededPermissionRows?: SeededPermissionRow[];
    }
  ) => {
    const restoreSpies: Array<() => void> = [];
    try {
      if (!sharedObUrl) {
        // 无 OceanBase 实例时，仅隔离模型权限缓存使用的 tmp_datas 读写，避免干扰 runInTransaction / S3TtlRepoToken 校验。
        const tmpStore = new Map<string, TmpDataDTO>();
        const buildDataId = <T extends TmpDataWithMetadataEnum>(
          type: T,
          metadata: TmpDataMetadata<T>
        ) => `${type}--${Object.values(metadata).join('--')}`;
        const getSpy = vi
          .spyOn(tmpDataController, 'getTmpData')
          .mockImplementation(
            async <T extends TmpDataWithMetadataEnum>({
              type,
              metadata
            }: {
              type: T;
              metadata: TmpDataMetadata<T>;
            }) => {
              const record = tmpStore.get(buildDataId(type, metadata));
              return record ? (record as TmpDataSchema<TmpDataType<T>>) : null;
            }
          );
        const setSpy = vi
          .spyOn(tmpDataController, 'setTmpData')
          .mockImplementation(
            async <T extends TmpDataWithMetadataEnum>({
              type,
              metadata,
              data
            }: {
              type: T;
              metadata: TmpDataMetadata<T>;
              data: TmpDataType<T>;
            }) => {
              const dataId = buildDataId(type, metadata);
              const record: TmpDataDTO = {
                _id: createEntityId(),
                dataId,
                data,
                expireAt: new Date(Date.now() + TmpDataExpireTime[type])
              };
              tmpStore.set(dataId, record);
              return record;
            }
          );
        restoreSpies.push(
          () => getSpy.mockRestore(),
          () => setSpy.mockRestore()
        );
      }
      await withBaseHybridOceanBaseMongoRuntime(fn, {
        oceanBaseUrl: sharedObUrl,
        authTeamId: options?.authTeamId,
        seededPermissionRows: options?.seededPermissionRows
      });
    } finally {
      for (const restore of restoreSpies) {
        restore();
      }
    }
  };

  return {
    setup,
    resetAfterEach,
    teardown,
    getOceanBaseUrl: () => sharedObUrl,
    hasRealOceanBase: () => Boolean(sharedObUrl),
    withHybridOceanBaseMongoRuntime
  };
};
