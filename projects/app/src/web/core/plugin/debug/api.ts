import { GET, POST } from '@/web/common/api/request';
import type {
  EnablePluginDebugChannelBodyType,
  EnablePluginDebugChannelResponseType,
  GetPluginDebugChannelResponseType,
  RefreshPluginDebugConnectionKeyBodyType,
  RefreshPluginDebugConnectionKeyResponseType,
  RevokePluginDebugChannelResponseType
} from '@fastgpt/global/openapi/core/plugin/debug/api';

export const enablePluginDebugChannel = (data: EnablePluginDebugChannelBodyType = {}) =>
  POST<EnablePluginDebugChannelResponseType>({ url: '/plugin/debug-channel/enable', data });

export const refreshPluginDebugConnectionKey = (
  data: RefreshPluginDebugConnectionKeyBodyType = {}
) =>
  POST<RefreshPluginDebugConnectionKeyResponseType>({
    url: '/plugin/debug-channel/key/refresh',
    data
  });

export const getPluginDebugChannel = () =>
  GET<GetPluginDebugChannelResponseType>({ url: '/plugin/debug-channel', params: {} });

export const revokePluginDebugChannel = () =>
  POST<RevokePluginDebugChannelResponseType>({ url: '/plugin/debug-channel/revoke', data: {} });
