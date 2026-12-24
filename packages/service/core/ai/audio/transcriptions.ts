import type { Readable } from 'node:stream';
import { getModelAxiosConfig, getModelRequestClient } from '../config';
import { assertTeamModelRuntimeLimit } from '../model/rateLimit';
import { normalizeRelayNoChannelError } from '../../../thirdProvider/aiproxy/error';
import FormData from 'form-data';
import { type STTModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { STTUpstreamUsageType } from '@fastgpt/global/core/ai/audio/type';

export const aiTranscriptions = async ({
  model: modelData,
  fileStream,
  filename,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model: STTModelDataType;
  fileStream: Readable;
  filename: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRequestStart?: () => void;
}) => {
  if (!modelData) {
    return Promise.reject(new UserError('no model'));
  }

  const data = new FormData();
  data.append('model', modelData.model);
  data.append('file', fileStream, { filename });

  const axiosConfig = getModelAxiosConfig({
    model: modelData,
    defaultPath: '/audio/transcriptions',
    headers: {
      ...data.getHeaders(),
      ...headers
    } as Record<string, string>
  });
  await assertTeamModelRuntimeLimit({ model: modelData });
  onRequestStart?.();

  try {
    const { data: result } = await getModelRequestClient(modelData).post<{
      text: string;
      usage?: STTUpstreamUsageType;
    }>(axiosConfig.url, data, {
      headers: axiosConfig.headers,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      signal
    });

    return result;
  } catch (e) {
    throw normalizeRelayNoChannelError(e);
  }
};
