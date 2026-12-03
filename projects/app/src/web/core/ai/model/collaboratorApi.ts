import { GET, POST } from '@/web/common/api/request';
import type {
  CollaboratorListType,
  UpdateClbPermissionProps
} from '@fastgpt/global/support/permission/collaborator';
import type { ModelCollaboratorBatchListResponse } from '@fastgpt/global/support/permission/model/controller.schema';

export const getModelCollaborators = (modelId: string) =>
  GET<CollaboratorListType>({ url: '/proApi/system/model/collaborator/list', params: { modelId } });
export const getBatchModelCollaborators = (modelIds: string[]) =>
  POST<ModelCollaboratorBatchListResponse>({
    url: '/proApi/system/model/collaborator/batchList',
    data: {
      modelIds
    }
  });
export const updateModelCollaborators = (
  props: UpdateClbPermissionProps & { modelIds: string[] }
) => POST({ url: '/proApi/system/model/collaborator/update', data: props });
