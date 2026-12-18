import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import {
  PluginDebugChannelStatusReadSchema,
  type EnablePluginDebugChannelBodyType,
  type EnablePluginDebugChannelResponseType,
  type GetPluginDebugChannelResponseType,
  type RefreshPluginDebugConnectionKeyBodyType,
  type RefreshPluginDebugConnectionKeyResponseType,
  type RevokePluginDebugChannelResponseType
} from '@fastgpt/global/openapi/core/plugin/debug/api';

const normalizePluginDebugChannelResponse = <T extends { status: unknown }>(
  response: T,
  label: string
): Omit<T, 'status'> & {
  status: ReturnType<typeof PluginDebugChannelStatusReadSchema.parse>;
} => {
  const valid = assertResponseObject(response, label);
  return {
    ...valid,
    status: PluginDebugChannelStatusReadSchema.parse(valid.status)
  };
};

export const enablePluginDebugChannel = async (
  data: EnablePluginDebugChannelBodyType = {}
): Promise<EnablePluginDebugChannelResponseType> =>
  normalizePluginDebugChannelResponse(
    await POST<EnablePluginDebugChannelResponseType>({
      url: '/plugin/debug-channel/enable',
      data
    }),
    'enable plugin debug channel'
  );

export const refreshPluginDebugConnectionKey = async (
  data: RefreshPluginDebugConnectionKeyBodyType = {}
): Promise<RefreshPluginDebugConnectionKeyResponseType> =>
  normalizePluginDebugChannelResponse(
    await POST<RefreshPluginDebugConnectionKeyResponseType>({
      url: '/plugin/debug-channel/key/refresh',
      data
    }),
    'refresh plugin debug connection key'
  );

export const getPluginDebugChannel = async (): Promise<GetPluginDebugChannelResponseType> =>
  normalizePluginDebugChannelResponse(
    await GET<GetPluginDebugChannelResponseType>({ url: '/plugin/debug-channel', params: {} }),
    'plugin debug channel'
  );

export const revokePluginDebugChannel = () =>
  POST<RevokePluginDebugChannelResponseType>({ url: '/plugin/debug-channel/revoke', data: {} });
