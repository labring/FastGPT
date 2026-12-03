import {
  TmpDataExpireTime,
  type TmpDataMetadata,
  type TmpDataType,
  type TmpDataWithMetadataEnum
} from '@fastgpt/global/support/tmpData/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { type TmpDataSchema } from '@fastgpt/global/support/tmpData/type';

function getDataId<T extends TmpDataWithMetadataEnum>(type: T, metadata: TmpDataMetadata<T>) {
  return `${type}--${Object.values(metadata).join('--')}`;
}

export async function getTmpData<T extends TmpDataWithMetadataEnum>({
  type,
  metadata
}: {
  type: T;
  metadata: TmpDataMetadata<T>;
}): Promise<TmpDataSchema<TmpDataType<T>> | null> {
  const record = await injectRepo(TmpDataRepoToken).findActiveByDataId({
    dataId: getDataId(type, metadata)
  });
  return record ? (record as TmpDataSchema<TmpDataType<T>>) : null;
}

export async function setTmpData<T extends TmpDataWithMetadataEnum>({
  type,
  metadata,
  data
}: {
  type: T;
  metadata: TmpDataMetadata<T>;
  data: TmpDataType<T>;
}) {
  return injectRepo(TmpDataRepoToken).upsert({
    data: {
      dataId: getDataId(type, metadata),
      data,
      ttlMs: TmpDataExpireTime[type]
    }
  });
}
