import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveMemberWriteCheckModeFromAuthType } from '@fastgpt/service/support/user/memberWriteBarrier';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  CreateLinkCollectionBodySchema,
  type CreateCollectionWithResultResponseType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';

async function handler(req: ApiRequestProps): Promise<CreateCollectionWithResultResponseType> {
  const { link, ...body } = parseApiInput({ req, bodySchema: CreateLinkCollectionBodySchema }).body;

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

  const collectionType = DatasetCollectionTypeEnum.link;
  const result = await createCollectionAndInsertData({
    dataset,
    modelAuthContext,
    memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
    createCollectionParams: {
      ...body,
      name: link,
      teamId,
      tmbId,
      type: collectionType,
      metadata: {
        relatedImgId: link,
        webPageSelector: body?.metadata?.webPageSelector
      },
      rawLink: link
    }
  });

  void addAuditLog(
    await buildCollectionCreateAuditLog({
      teamId,
      tmbId,
      dataset,
      collection: {
        _id: result.collectionId,
        name: link,
        type: collectionType,
        parentId: body.parentId
      }
    })
  );

  return result;
}

export default NextAPI(handler);
