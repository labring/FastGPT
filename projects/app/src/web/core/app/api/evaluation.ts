import { DELETE, POST } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import type {
  listEvalItemsBody,
  listEvaluationsBody,
  retryEvalItemBody,
  updateEvalItemBody
} from '@fastgpt/global/core/app/evaluation/api';
import {
  EvaluationStatusReadSchema,
  type evaluationType,
  type listEvalItemsItem
} from '@fastgpt/global/core/app/evaluation/type';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import type { DeleteEvaluationItemQueryType } from '@fastgpt/global/openapi/core/app/evaluation/api';

export const postCreateEvaluation = ({
  file,
  name,
  evalModelId,
  appId,
  percentListen
}: {
  file: File;
  name: string;
  evalModelId: string;
  appId: string;
  percentListen: (percent: number) => void;
}) => {
  const formData = new FormData();
  formData.append('file', file, file.name);
  formData.append('data', JSON.stringify({ name, evalModelId, appId }));

  return POST({
    url: `/proApi/core/app/evaluation/create`,
    data: formData,
    config: {
      timeout: 600000,
      onUploadProgress: (e) => {
        if (!e.total) return;

        const percent = Math.round((e.loaded / e.total) * 100);
        percentListen?.(percent);
      }
    }
  });
};

export const getEvaluationList = (data: listEvaluationsBody) =>
  POST<PaginationResponse<evaluationType>>({ url: '/proApi/core/app/evaluation/list', data });

export const deleteEvaluation = (data: { evalId: string }) =>
  DELETE({ url: '/proApi/core/app/evaluation/delete', data });

export const getEvalItemsList = async (
  data: listEvalItemsBody
): Promise<PaginationResponse<listEvalItemsItem>> => {
  const response = await POST<PaginationResponse<listEvalItemsItem>>({
    url: '/proApi/core/app/evaluation/listItems',
    data
  });
  return normalizeListResponse(response, (item) => ({
    ...item,
    status: EvaluationStatusReadSchema.parse(item.status)
  }));
};

export const deleteEvalItem = (data: DeleteEvaluationItemQueryType) =>
  DELETE({ url: '/proApi/core/app/evaluation/deleteItem', data });

export const retryEvalItem = (data: retryEvalItemBody) =>
  POST({ url: '/proApi/core/app/evaluation/retryItem', data });

export const updateEvalItem = (data: updateEvalItemBody) =>
  POST({ url: '/proApi/core/app/evaluation/updateItem', data });
