import { GET, POST, PUT } from '@/web/common/api/request';
import type {
  GetModelStatusResponse,
  ModelStatusProbeConfigResponse,
  RunModelStatusProbeResponse,
  UpdateModelStatusProbeConfigBody,
  TestModelStatusWebhookBody,
  TestModelStatusWebhookResponse
} from '@fastgpt/global/openapi/admin/system/model/status';

const adminModelPath = '/admin/system/model';

export const getModelStatus = () =>
  GET<GetModelStatusResponse>({ url: adminModelPath + '/status' });
export const putModelStatusProbeConfig = (data: UpdateModelStatusProbeConfigBody) =>
  PUT<ModelStatusProbeConfigResponse>({ url: adminModelPath + '/status/config', data });
export const postModelStatusProbe = () =>
  POST<RunModelStatusProbeResponse>({
    url: adminModelPath + '/status/probe',
    data: {},
    config: { timeout: 600000 }
  });
export const postTestModelStatusWebhook = (data: TestModelStatusWebhookBody) =>
  POST<TestModelStatusWebhookResponse>({ url: adminModelPath + '/status/testWebhook', data });
