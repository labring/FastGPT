import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { processError } from '@fastgpt/service/common/response';

const mocks = vi.hoisted(() => ({
  getClientToolPreviewNode: vi.fn(),
  getLocale: vi.fn(),
  authApp: vi.fn(),
  authCert: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/utils/client', () => ({
  getClientToolPreviewNode: mocks.getClientToolPreviewNode
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

import handler from '@/pages/api/core/app/tool/getPreviewNode';

describe('get preview node handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLocale.mockReturnValue('zh');
    mocks.getClientToolPreviewNode.mockResolvedValue({
      id: 'node-id',
      pluginId: 'systemTool-weather',
      source: 'debug:tmbId:tmb-1',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'Weather',
      inputs: [],
      outputs: []
    });
  });

  it('passes debug source explicitly without encoding it into appId', async () => {
    mocks.authCert.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'tmb-1'
    });

    const res = await Call(handler, {
      query: {
        appId: 'systemTool-weather',
        versionId: '',
        source: 'debug:tmbId:tmb-1'
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.authCert).toHaveBeenCalledTimes(1);
    expect(mocks.getClientToolPreviewNode).toHaveBeenCalledWith({
      appId: 'systemTool-weather',
      versionId: '',
      getLatestVersion: undefined,
      lang: 'zh',
      source: 'debug:tmbId:tmb-1',
      tmbId: 'tmb-1'
    });
    expect(res.data).toMatchObject({
      pluginId: 'systemTool-weather',
      source: 'debug:tmbId:tmb-1'
    });
  });

  it('rejects unauthenticated preview requests for debug sources', async () => {
    mocks.authCert.mockRejectedValueOnce('unAuthorization');

    const res = await Call(handler, {
      query: {
        appId: 'systemTool-weather',
        versionId: '',
        source: 'debug:tmbId:tmb-victim'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe('unAuthorization');
    expect(mocks.getClientToolPreviewNode).not.toHaveBeenCalled();
  });

  it('authorizes parent app id when previewing untyped V2 child tool lookup ids', async () => {
    const parentId = '507f1f77bcf86cd799439031';
    mocks.getClientToolPreviewNode.mockResolvedValueOnce({
      id: 'node-id',
      pluginId: `mcp-${parentId}/get-weather`,
      flowNodeType: FlowNodeTypeEnum.tool,
      name: 'get-weather',
      inputs: [],
      outputs: []
    });

    const res = await Call(handler, {
      query: {
        appId: `${parentId}/get-weather`,
        versionId: ''
      }
    });

    expect(res.code).toBe(200);
    expect(mocks.authApp).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: parentId
      })
    );
    expect(res.data).toMatchObject({
      pluginId: `mcp-${parentId}/get-weather`
    });
  });

  it('returns HTTP 404 pluginUnExist via processError when a commercial system tool does not exist', async () => {
    mocks.getClientToolPreviewNode.mockRejectedValueOnce(PluginErrEnum.unExist);

    const res = await Call(handler, {
      query: {
        appId: 'commercial-missing-plugin',
        versionId: '',
        lang: 'en'
      }
    });

    expect(res.error).toBe(PluginErrEnum.unExist);
    expect(
      processError({
        error: res.error,
        url: '/api/core/app/tool/getPreviewNode?appId=commercial-missing-plugin&versionId=&lang=en'
      })
    ).toMatchObject({
      code: 508000,
      statusText: PluginErrEnum.unExist,
      httpStatus: 404
    });
  });
});
