import z from 'zod';
import type { AsyncCache } from '../../common/cache/type';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';

const DatasetCacheEntrySchema = z.object({
  value: z.unknown()
});

/**
 * 创建知识库 get/set 缓存适配器。namespace 隔离调用场景，key 哈希后落库，读取不续期。
 * 过期记录主动排除，不依赖 MongoDB TTL 清理时机；数据包装后可缓存数组及基础类型。
 */
export const createDatasetCache = ({
  namespace,
  ttlMs
}: {
  namespace: string;
  ttlMs: number;
}): AsyncCache => {
  const dataIdOf = (key: string) => `datasetCache:v1:${hashStr(JSON.stringify([namespace, key]))}`;
  const tmpDataRepo = injectRepo(TmpDataRepoToken);
  return {
    get: async (key) => {
      const entry = await tmpDataRepo.findActiveByDataId({
        dataId: dataIdOf(key)
      });
      const parsed = DatasetCacheEntrySchema.safeParse(entry?.data);
      return parsed.success ? parsed.data.value : undefined;
    },
    set: async (key, value) => {
      await tmpDataRepo.upsert({
        data: {
          dataId: dataIdOf(key),
          data: { value },
          ttlMs
        }
      });
    }
  };
};
