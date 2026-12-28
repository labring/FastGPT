import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveMemberWriteCheckModeFromAuthType } from '@fastgpt/service/support/user/memberWriteBarrier';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import {
  CreateTextCollectionBodySchema,
  type CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';

async function handler(req: ApiRequestProps): Promise<CreateCollectionWithResultResponseType> {
  const { name, text, ...body } = parseApiInput({
    req,
    bodySchema: CreateTextCollectionBodySchema
  }).body;

  const { teamId, tmbId, isRoot, authType, dataset } = await authDatasetCollectionCreate({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: body.datasetId,
    parentId: body.parentId
  });
  const modelAuthContext = await getDatasetModelAuthContext({
    dataset,
    teamId,
    tmbId,
    isRoot
  });

  // Check dataset limit
  await checkDatasetIndexLimit({
    teamId,
    insertLen: 1
  });

  const filename = `${name}.txt`;
  const s3DatasetSource = getS3DatasetSource();
  const key = await s3DatasetSource.upload({
    datasetId: String(dataset._id),
    buffer: Buffer.from(text),
    filename,
    contentType: 'text/plain; charset=UTF-8'
  });

  const collectionType = DatasetCollectionTypeEnum.file;
  // createCollectionAndInsertData 事务内已原子移除 fileId 的 S3 TTL，避免在事务外重复删除。
  const res = await createCollectionAndInsertData({
    dataset,
    modelAuthContext,
    memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
    createCollectionParams: {
      ...body,
      teamId,
      tmbId,
      type: collectionType,
      fileId: key,
      name: filename
    }
  });

  void addAuditLog(
    await buildCollectionCreateAuditLog({
      teamId,
      tmbId,
      dataset,
      collection: {
        _id: res.collectionId,
        name: filename,
        type: collectionType,
        parentId: body.parentId
      }
    })
  );

  return res;
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '10mb'
    }
  }
};

export default NextAPI(handler);
