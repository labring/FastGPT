import { describe, it, expect } from 'vitest';
import {
  filterApiDatasetServerPublicData,
  toApiDatasetSuccess,
  toApiDatasetError,
  classifyApiDatasetError,
  toValidApiFileDate
} from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';

const defaultSwitches = {
  permissionSync: false
};

describe('filterApiDatasetServerPublicData', () => {
  it('should return undefined when apiDatasetServer is undefined', () => {
    const result = filterApiDatasetServerPublicData(undefined);
    expect(result).toBeUndefined();
  });

  it('should return object with all undefined servers when input has no servers', () => {
    const input: ApiDatasetServerType = {};
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: undefined,
      yuqueServer: undefined,
      feishuServer: undefined,
      dingtalkServer: undefined
    });
  });

  it('should keep permission sync switches so the frontend can round-trip them', () => {
    const result = filterApiDatasetServerPublicData({
      apiServer: { baseUrl: 'https://api.example.com' },
      permissionSync: true
    });

    expect(result).toMatchObject({
      permissionSync: true
    });
  });

  it('should filter apiServer and clear authorization', () => {
    const input: ApiDatasetServerType = {
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: 'secret-token-123',
        basePath: '/v1'
      }
    };
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: '',
        basePath: '/v1'
      },
      yuqueServer: undefined,
      feishuServer: undefined,
      dingtalkServer: undefined
    });
  });

  it('should filter yuqueServer and clear token', () => {
    const input: ApiDatasetServerType = {
      yuqueServer: {
        userId: 'user-123',
        token: 'secret-yuque-token',
        basePath: '/docs'
      }
    };
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: undefined,
      yuqueServer: {
        userId: 'user-123',
        token: '',
        basePath: '/docs'
      },
      feishuServer: undefined,
      dingtalkServer: undefined
    });
  });

  it('should filter feishuServer and clear appSecret', () => {
    const input: ApiDatasetServerType = {
      feishuServer: {
        appId: 'app-123',
        appSecret: 'secret-feishu-key',
        folderToken: 'folder-token-456'
      }
    };
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: undefined,
      yuqueServer: undefined,
      feishuServer: {
        appId: 'app-123',
        appSecret: '',
        folderToken: 'folder-token-456'
      },
      dingtalkServer: undefined
    });
  });

  it('should handle servers with optional fields as undefined', () => {
    const input: ApiDatasetServerType = {
      apiServer: {
        baseUrl: 'https://api.example.com'
        // authorization and basePath are optional
      },
      yuqueServer: {
        userId: 'user-id'
        // token and basePath are optional
      },
      feishuServer: {
        appId: 'app-id',
        folderToken: 'folder-token'
        // appSecret is optional
      }
    };
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: {
        baseUrl: 'https://api.example.com',
        authorization: '',
        basePath: undefined
      },
      yuqueServer: {
        userId: 'user-id',
        token: '',
        basePath: undefined
      },
      feishuServer: {
        appId: 'app-id',
        appSecret: '',
        folderToken: 'folder-token'
      },
      dingtalkServer: undefined
    });
  });

  it('should filter dingtalkServer and clear appSecret', () => {
    const input: ApiDatasetServerType = {
      dingtalkServer: {
        appKey: 'ding-app',
        appSecret: 'ding-secret',
        userId: 'user-id',
        operatorId: 'operator-id',
        workspaceId: 'workspace-id',
        rootNodeId: 'root-node-id',
        workspaceName: 'Workspace'
      }
    };
    const result = filterApiDatasetServerPublicData(input);

    expect(result).toEqual({
      ...defaultSwitches,
      apiServer: undefined,
      yuqueServer: undefined,
      feishuServer: undefined,
      dingtalkServer: {
        appKey: 'ding-app',
        appSecret: '',
        userId: 'user-id',
        operatorId: 'operator-id',
        workspaceId: 'workspace-id',
        rootNodeId: 'root-node-id',
        workspaceName: 'Workspace'
      }
    });
  });
});

describe('toApiDatasetSuccess', () => {
  it.each([undefined, null, 0, '', { id: 'doc' }])('原样保留成功数据 %j', (data) => {
    expect(toApiDatasetSuccess(data)).toEqual({ success: true, data });
  });
});

describe('toApiDatasetError', () => {
  it.each([undefined, 404])('错误状态 %s 以 resolve 数据表达', (status) => {
    expect(toApiDatasetError({ code: 'NOT_FOUND', message: '文件不存在', status })).toEqual({
      success: false,
      code: 'NOT_FOUND',
      message: '文件不存在',
      status
    });
  });
});

describe('classifyApiDatasetError', () => {
  it.each([
    [undefined, 'UNKNOWN_ERROR', '未知错误', undefined],
    [{ status: 404, message: '' }, 'NOT_FOUND', '文件不存在', 404],
    [{ statusCode: 429, message: '' }, 'RATE_LIMIT', '请求过于频繁', 429],
    [{ response: { status: 401 }, message: '' }, 'UNAUTHORIZED', '鉴权失败或无权限', 401],
    [{ status: 403, msg: 'denied' }, 'UNAUTHORIZED', 'denied', 403],
    [{ status: 500, message: '' }, 'SERVER_ERROR', '服务或网络异常', 500],
    [{ status: 503, error: 'unavailable' }, 'SERVER_ERROR', 'unavailable', 503],
    [{ status: 499, message: 'unexpected' }, 'UNKNOWN_ERROR', 'unexpected', 499],
    [{ message: '文件不存在' }, 'NOT_FOUND', '文件不存在', 404],
    ['not found', 'NOT_FOUND', 'not found', 404],
    ['too many requests', 'RATE_LIMIT', 'too many requests', 429],
    ['无权限', 'UNAUTHORIZED', '无权限', 403],
    ['network timeout', 'NETWORK_ERROR', 'network timeout', undefined],
    ['unexpected', 'UNKNOWN_ERROR', 'unexpected', undefined]
  ])('归一化 %j', (error, code, message, status) => {
    expect(classifyApiDatasetError(error)).toEqual({ success: false, code, message, status });
  });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ECONNABORTED', 'ERR_NETWORK'])(
    '网络错误 %s 不允许触发删除',
    (code) => {
      expect(classifyApiDatasetError({ code, message: '' })).toEqual({
        success: false,
        code: 'NETWORK_ERROR',
        message: '服务或网络异常',
        status: undefined
      });
    }
  );

  it.each([
    [403, 'UNAUTHORIZED'],
    [429, 'RATE_LIMIT'],
    [503, 'SERVER_ERROR'],
    [400, 'UNKNOWN_ERROR']
  ])('明确状态 %s 不被 not found 文案覆盖', (status, code) => {
    expect(
      classifyApiDatasetError({ status, message: 'upstream resource not found' })
    ).toMatchObject({ success: false, code, status });
  });

  it.each([
    [{ code: 'ECONNRESET', message: 'not found' }, 'NETWORK_ERROR', 'not found'],
    [{ code: 970003, message: 'not found' }, 'UNKNOWN_ERROR', 'not found'],
    [{ code: 'ERR_BAD_REQUEST', message: 'not found' }, 'UNKNOWN_ERROR', 'not found'],
    [
      { code: 'ECONNRESET', response: { data: { code: 'NOT_FOUND', message: 'missing' } } },
      'NETWORK_ERROR',
      'missing'
    ],
    [{ code: 'UNAUTHORIZED', message: 'not found' }, 'UNAUTHORIZED', 'not found'],
    [
      { response: { status: 403, data: { code: 'NOT_FOUND', msg: 'denied' } }, message: 'failed' },
      'UNAUTHORIZED',
      'denied'
    ],
    [{ response: { data: { error: 'network timeout' } } }, 'NETWORK_ERROR', 'network timeout'],
    [{ response: { data: '文件不存在' } }, 'NOT_FOUND', '文件不存在'],
    [{ data: 'too many requests' }, 'RATE_LIMIT', 'too many requests'],
    [{ message: 'forbidden: file not found' }, 'UNAUTHORIZED', 'forbidden: file not found'],
    [
      { message: 'network timeout: file not found' },
      'NETWORK_ERROR',
      'network timeout: file not found'
    ],
    [{ status: 200, message: '文件不存在' }, 'NOT_FOUND', '文件不存在'],
    [{ status: '503', message: 'unexpected' }, 'UNKNOWN_ERROR', 'unexpected']
  ])('保留结构化错误和旧协议文案 %#', (error, code, message) => {
    expect(classifyApiDatasetError(error)).toMatchObject({ success: false, code, message });
  });

  it.each([
    'NOT_FOUND',
    'RATE_LIMIT',
    'UNAUTHORIZED',
    'NETWORK_ERROR',
    'SERVER_ERROR',
    'INVALID_PARAMS',
    'UNKNOWN_ERROR'
  ])('已归一化协议 %s 不依赖文案再次判断', (code) => {
    expect(classifyApiDatasetError({ success: false, code, message: 'failed' })).toMatchObject({
      code
    });
  });
});

describe('toValidApiFileDate', () => {
  it.each([
    [new Date('2024-11-26T03:05:24.759Z'), '2024-11-26T03:05:24.759Z'],
    [1700000000000, '2023-11-14T22:13:20.000Z'],
    ['2024-11-26T03:05:24.759Z', '2024-11-26T03:05:24.759Z'],
    ['2024-11-26T03:05:24.123Z', '2024-11-26T03:05:24.123Z'],
    // 毫秒以下为零时无损：固定输出 6 位小数的 provider 仍可预筛
    ['2024-11-26T03:05:24.123000Z', '2024-11-26T03:05:24.123Z'],
    ['2024-11-26T03:05:24.1230Z', '2024-11-26T03:05:24.123Z'],
    ['2024-11-26T03:05:24.000000Z', '2024-11-26T03:05:24.000Z'],
    ['2024-11-26T03:05:24+08:00', '2024-11-25T19:05:24.000Z'],
    ['2024-11-26T03:05:24+0800', '2024-11-25T19:05:24.000Z'],
    ['2024-11-26', '2024-11-26T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z']
  ])('接受可信时间 %#', (value, expected) => {
    expect(toValidApiFileDate(value)?.toISOString()).toBe(expected);
  });

  it.each([
    null,
    undefined,
    '',
    true,
    false,
    {},
    [],
    'not-a-date',
    '2024-13-45',
    // 日历非法：宽松解析会归一成下个月/被截断成同一毫秒，必须拒绝
    '2026-02-30',
    '2026-04-31',
    '2025-02-29',
    '2026-00-10',
    '2026-01-00',
    // 时间与时区越界
    '2026-01-01T24:00:00Z',
    '2026-01-01T12:60:00Z',
    '2026-01-01T12:00:60Z',
    '2026-01-01T00:00:00+24:00',
    '2026-01-01T00:00:00+08:60',
    // 秒小数超过毫秒精度且第四位起非零：折算会丢弃精度，折叠成同一时间
    '2026-01-01T00:00:00.123456789Z',
    '2026-01-01T00:00:00.1230001Z',
    '2026-01-01T00:00:00.1239Z',
    1.5,
    NaN,
    Infinity
  ])('非法或缺失时间 %j 返回 undefined', (value) => {
    expect(toValidApiFileDate(value)).toBeUndefined();
  });
});
