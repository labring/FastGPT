import { GET, POST } from '@/web/common/api/request';
import type {
  GetDatasetCollaboratorListResponse,
  UpdateDatasetCollaboratorBody
} from '@fastgpt/global/openapi/core/dataset/api';

export const getCollaboratorList = (datasetId: string) =>
  GET<GetDatasetCollaboratorListResponse>({
    url: '/proApi/core/dataset/collaborator/list',
    params: { datasetId }
  });

export const postUpdateDatasetCollaborators = (body: UpdateDatasetCollaboratorBody) =>
  POST({ url: '/proApi/core/dataset/collaborator/update', data: body });
