import { GET, POST, PUT } from '@/web/common/api/request';
import { normalizeArrayResponse } from '@/web/common/api/readBoundary';
import {
  ModelStatusProbeStatusReadSchema,
  summarizeModelStatuses
} from '@fastgpt/global/core/ai/model/status';
import type {
  GetModelStatusResponse,
  ModelStatusProbeConfigResponse,
  RunModelStatusProbeResponse,
  UpdateModelStatusProbeConfigBody,
  TestModelStatusWebhookBody,
  TestModelStatusWebhookResponse
} from '@fastgpt/global/openapi/admin/system/model/status';

const adminModelPath = '/admin/system/model';

/** 获取模型状态快照，并在 HTTP 读边界归一化跨版本探测状态并按归一化明细重算汇总计数。 */
export const getModelStatus = async (): Promise<GetModelStatusResponse> => {
  const response = await GET<GetModelStatusResponse>({ url: adminModelPath + '/status' });
  const models = normalizeArrayResponse(response?.models, (model) => ({
    ...model,
    status: ModelStatusProbeStatusReadSchema.parse(model.status),
    latest: model.latest
      ? {
          ...model.latest,
          status: ModelStatusProbeStatusReadSchema.parse(model.latest.status)
        }
      : null,
    points: normalizeArrayResponse(model.points, (point) => ({
      ...point,
      status: ModelStatusProbeStatusReadSchema.parse(point.status)
    }))
  }));
  return {
    ...response,
    summary: summarizeModelStatuses(models),
    models
  };
};
export const putModelStatusProbeConfig = (data: UpdateModelStatusProbeConfigBody) =>
  PUT<ModelStatusProbeConfigResponse>({ url: adminModelPath + '/status/config', data });
export const postModelStatusProbe = async (): Promise<RunModelStatusProbeResponse> => {
  const response = await POST<RunModelStatusProbeResponse>({
    url: adminModelPath + '/status/probe',
    data: {},
    config: { timeout: 600000 }
  });
  return {
    ...response,
    records: normalizeArrayResponse(response?.records, (record) => ({
      ...record,
      status: ModelStatusProbeStatusReadSchema.parse(record.status)
    }))
  };
};
export const postTestModelStatusWebhook = (data: TestModelStatusWebhookBody) =>
  POST<TestModelStatusWebhookResponse>({ url: adminModelPath + '/status/testWebhook', data });
