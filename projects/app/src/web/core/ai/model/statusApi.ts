import { GET, POST, PUT } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import {
  ModelStatusProbeStatusReadSchema,
  ModelStatusProbeTypeReadSchema,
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

/** 获取模型状态快照，并在 HTTP 读边界校验必需响应结构、归一化跨版本探测状态及重算汇总计数。 */
export const getModelStatus = async (): Promise<GetModelStatusResponse> => {
  const response = assertResponseObject(
    await GET<GetModelStatusResponse>({ url: adminModelPath + '/status' }),
    'model status'
  );
  assertResponseObject(response.config, 'model status config');
  const models = normalizeArrayResponse(response.models, (rawModel) => {
    const model = assertResponseObject(rawModel, 'model status item');
    return {
      ...model,
      type: ModelStatusProbeTypeReadSchema.parse(model.type),
      status: ModelStatusProbeStatusReadSchema.parse(model.status),
      latest: model.latest
        ? {
            ...assertResponseObject(model.latest, 'model status latest'),
            type: ModelStatusProbeTypeReadSchema.parse(model.latest.type),
            status: ModelStatusProbeStatusReadSchema.parse(model.latest.status)
          }
        : null,
      points: normalizeArrayResponse(model.points, (rawPoint) => {
        const point = assertResponseObject(rawPoint, 'model status point');
        return {
          ...point,
          status: ModelStatusProbeStatusReadSchema.parse(point.status)
        };
      })
    };
  });
  return {
    ...response,
    summary: summarizeModelStatuses(models),
    models
  };
};
export const putModelStatusProbeConfig = (data: UpdateModelStatusProbeConfigBody) =>
  PUT<ModelStatusProbeConfigResponse>({ url: adminModelPath + '/status/config', data });
export const postModelStatusProbe = async (): Promise<RunModelStatusProbeResponse> => {
  const response = assertResponseObject(
    await POST<RunModelStatusProbeResponse>({
      url: adminModelPath + '/status/probe',
      data: {},
      config: { timeout: 600000 }
    }),
    'model status probe'
  );
  return {
    ...response,
    records: normalizeArrayResponse(response.records, (rawRecord) => {
      const record = assertResponseObject(rawRecord, 'model status probe record');
      return {
        ...record,
        type: ModelStatusProbeTypeReadSchema.parse(record.type),
        status: ModelStatusProbeStatusReadSchema.parse(record.status)
      };
    })
  };
};
export const postTestModelStatusWebhook = (data: TestModelStatusWebhookBody) =>
  POST<TestModelStatusWebhookResponse>({ url: adminModelPath + '/status/testWebhook', data });
