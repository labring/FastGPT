import { workflowScheduleMessages } from '@fastgpt/service/core/workflow/dispatch/schedule/messages';
import { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { LocaleList } from '@fastgpt/global/common/i18n/type';
import { ERROR_ENUM, ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { getErrText, UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  WORKFLOW_INTERRUPTED_I18N_MESSAGE,
  WORKFLOW_SERVICE_UNAVAILABLE_I18N_MESSAGES,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';
import {
  createApiI18n,
  getRequestLocale,
  translateApiMessage
} from '@fastgpt/service/common/i18n/request';

vi.unmock('@fastgpt/service/common/response');
import { getSseErrorResponse, jsonRes, sseErrRes } from '@fastgpt/service/common/response';

const withI18n = createApiI18n(generatedLoaders);
const key = ERROR_RESPONSE[ERROR_ENUM.unAuthorization].message;

/** 构造只承载请求语言和响应结果的 HTTP 边界，不依赖业务鉴权或数据库。 */
const httpObjects = (headers: Record<string, string> = {}) => {
  const req = { headers } as NodeApiRequest;
  const baseRes = new ServerResponse(req);
  vi.spyOn(baseRes, 'write').mockReturnValue(true);
  vi.spyOn(baseRes, 'setHeader').mockReturnThis();
  vi.spyOn(baseRes, 'getHeader').mockReturnValue(undefined);
  const res: NodeApiResponse = Object.assign(baseRes, {
    status: vi.fn<NodeApiResponse['status']>().mockReturnThis(),
    json: vi.fn<NodeApiResponse['json']>()
  });
  return { req, res };
};

describe('createApiI18n and translateApiMessage', () => {
  it.each([
    [
      'NEXT_LOCALE=zh-CN',
      '工作流已达到最大运行步数，请检查循环逻辑',
      '工作流存在死循环，请修改后重试'
    ],
    [
      'NEXT_LOCALE=en',
      'The workflow reached its step limit. Check the loop logic.',
      'The workflow contains an infinite loop. Fix it and try again.'
    ],
    [
      '',
      'The workflow reached its step limit. Check the loop logic.',
      'The workflow contains an infinite loop. Fix it and try again.'
    ]
  ])('按 Cookie 翻译工作流调度错误，缺省使用英文 %s', async (cookie, steps, loop) => {
    const http = httpObjects(cookie ? { cookie } : {});
    await withI18n(http, () => {
      const error = new UserError(workflowScheduleMessages.stepLimit);
      jsonRes(http.res, { error });
      expect(http.res.json).toHaveBeenCalledWith(expect.objectContaining({ message: steps }));
      const frame = getSseErrorResponse(new UserError(workflowScheduleMessages.deadLoop), http.res);
      expect(JSON.parse(frame.data).message).toBe(loop);
    });
  });

  it.each([
    ['zh-CN', '凭证错误'],
    ['en', 'Unauthorized'],
    ['zh-Hant', '憑證錯誤'],
    ['ko-KR', '인증 정보 오류']
  ])(
    'translates JSON and SSE in %s without mutating the error registry',
    async (locale, message) => {
      const { req, res } = httpObjects({ 'x-fastgpt-language': locale });
      await withI18n({ req, res }, () => {
        jsonRes(res, { code: 500, error: ERROR_ENUM.unAuthorization });
        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ code: 401, statusText: ERROR_ENUM.unAuthorization, message })
        );
        expect(JSON.parse(getSseErrorResponse(ERROR_ENUM.unAuthorization, res).data)).toMatchObject(
          {
            code: 401,
            statusText: ERROR_ENUM.unAuthorization,
            message
          }
        );
      });
      expect(ERROR_RESPONSE[ERROR_ENUM.unAuthorization].message).toBe(key);
      expect(getRequestLocale()).toBeUndefined();
      expect(translateApiMessage(key)).toBe(key);
    }
  );

  it('isolates concurrent languages and keeps the response language outside the async scope', async () => {
    const chinese = httpObjects({ 'x-fastgpt-language': 'zh-CN' });
    const english = httpObjects({ 'x-fastgpt-language': 'en' });
    await Promise.all(
      [chinese, english].map((http) =>
        withI18n(http, async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(getRequestLocale()).toBe(http.req.headers['x-fastgpt-language']);
          expect(translateApiMessage(key)).toBe(http === chinese ? '凭证错误' : 'Unauthorized');
        })
      )
    );
    // 模拟 SDK 在请求作用域外触发 TTS / SSE 错误回调。
    jsonRes(chinese.res, { error: ERROR_ENUM.unAuthorization });
    expect(chinese.res.json).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: '凭证错误' })
    );
    sseErrRes(english.res, ERROR_ENUM.unAuthorization);
    expect(english.res.write).toHaveBeenCalledWith(expect.stringContaining('Unauthorized'));
  });

  it('handles displayMessage, direct keys and explicit 4xx messages without translating data or raw text', async () => {
    const http = httpObjects({ cookie: 'NEXT_LOCALE=zh-CN', 'x-fastgpt-share-language': 'en' });
    await withI18n(http, () => {
      const error = new UserConfigError('Internal diagnostic', 'dataset:search_targets_required');
      jsonRes(http.res, { code: 500, error });
      expect(http.res.status).toHaveBeenLastCalledWith(400);
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: 'At least one dataset is required',
          errorType: 'UserError'
        })
      );
      jsonRes(http.res, {
        error: new UserError(ERROR_ENUM.unAuthorization, 'common:error.missingParams')
      });
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: 401, message: 'Insufficient parameters' })
      );
      jsonRes(http.res, {
        error: 'common:error.missingParams',
        message: 'common:api_error.validation_error'
      });
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: 'Data validation error' })
      );
      const data = { errorText: key };
      jsonRes(http.res, { code: 400, message: key, data });
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: 'Unauthorized', data })
      );
      const upstream = { code: 401, statusText: 'unAuthorization', message: '凭证错误' };
      jsonRes(http.res, { code: 500, error: upstream });
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: 401,
          statusText: 'unAuthorization',
          message: 'Unauthorized'
        })
      );
      expect(JSON.parse(getSseErrorResponse(upstream, http.res).data)).toMatchObject({
        code: 401,
        message: 'Unauthorized'
      });
      jsonRes(http.res, {
        code: 500,
        error: { ...upstream, code: 999, message: 'Original reason' }
      });
      expect(http.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: 500, message: 'Original reason' })
      );
      for (const original of [
        'common:missing_key:keep_the_whole_string',
        'unknown:message',
        'https://example.com/common:Confirm',
        'Upstream error: common:Confirm',
        '{"message":"common:Confirm"}',
        'Confirm',
        ''
      ]) {
        expect(translateApiMessage(original)).toBe(original);
      }
    });

    // Workflow 503 护栏与中断提示按请求语言翻译，同时保留 data.reason 与全部 LocaleList 覆盖。
    const zhHttp = httpObjects({ 'x-fastgpt-language': 'zh-CN' });
    await withI18n(zhHttp, () => {
      const indetErr = new WorkflowServiceUnavailableError({
        reason: 'enqueue_indeterminate',
        message: 'Internal worker claim diagnostic'
      });
      expect(getErrText(indetErr)).toBe(indetErr.displayMessage);
      expect(indetErr.message).toBe('Internal worker claim diagnostic');
      jsonRes(zhHttp.res, { code: 503, error: indetErr });
      expect(zhHttp.res.status).toHaveBeenLastCalledWith(503);
      expect(zhHttp.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          code: 503,
          data: { reason: 'enqueue_indeterminate' },
          message: expect.stringContaining('运行状态')
        })
      );
      const truncErr = new WorkflowServiceUnavailableError({
        reason: 'stream_truncated',
        message: 'Internal stream tail diagnostic'
      });
      expect(JSON.parse(getSseErrorResponse(truncErr, zhHttp.res).data).message).toContain(
        '请刷新查看结果'
      );
      expect(
        JSON.parse(
          getSseErrorResponse(new Error(WORKFLOW_INTERRUPTED_I18N_MESSAGE), zhHttp.res).data
        ).message
      ).toContain('中断');
    });
    const keys = [
      ...Object.values(WORKFLOW_SERVICE_UNAVAILABLE_I18N_MESSAGES),
      ...Object.values(workflowScheduleMessages),
      'common:api_error.workflow_invalid_structure',
      'common:api_error.workflow_invalid_entry',
      'common:api_error.workflow_invalid_reference',
      WORKFLOW_INTERRUPTED_I18N_MESSAGE
    ];
    for (const locale of LocaleList) {
      const common = (await generatedLoaders[locale].common()).default;
      for (const k of keys) {
        const message = common[k.replace(/^common:/, '')];
        expect(message, `${locale}:${k}`).toBeTruthy();
        expect(message, `${locale}:${k}`).not.toContain('{{');
      }
    }
  });

  it('preserves business execution on resource failure and retries loading on the next request', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('resource unavailable'))
      .mockResolvedValue({
        default: { message: 'English fallback' }
      });
    const loaders = {
      en: { common: load },
      'zh-CN': { common: async () => ({ default: {} }) },
      'zh-Hant': { common: load },
      'ko-KR': { common: load },
      'tr-TR': { common: load },
      ar: { common: load }
    };
    const run = createApiI18n(loaders);
    const http = httpObjects({ 'x-fastgpt-language': 'zh-CN' });
    const business = vi.fn(() => translateApiMessage('common:message'));
    expect(await run(http, business)).toBe('common:message');
    expect(await run(http, business)).toBe('English fallback');
    expect(await run(http, business)).toBe('English fallback');
    expect(load).toHaveBeenCalledTimes(2);
    expect(business).toHaveBeenCalledTimes(3);
  });

  it('defaults requests without language preferences to English', async () => {
    const http = httpObjects();
    await withI18n(http, () => expect(translateApiMessage(key)).toBe('Unauthorized'));
  });

  it('interpolates params in translateApiMessageWithParams and createToolSecretUserError safely', async () => {
    const { createToolSecretUserError } = await import('@fastgpt/service/core/plugin/secret/utils');
    const { translateApiMessageWithParams } = await import('@fastgpt/service/common/i18n/request');
    const { i18nT } = await import('@fastgpt/global/common/i18n/utils');
    const { ERROR_ENUM } = await import('@fastgpt/global/common/error/errorCode');
    void ERROR_ENUM;

    const appZh = {
      tool_secret_error_not_configured: '工具密钥尚未配置',
      tool_secret_error_missing_fields: '缺少必填密钥字段：{{fields}}'
    };
    const appEn = {
      tool_secret_error_not_configured: 'Tool secret is not configured',
      tool_secret_error_missing_fields: 'Missing required secret fields: {{fields}}'
    };
    const emptyLoader = async () => ({ default: {} });
    const run = createApiI18n({
      en: { common: emptyLoader, app: async () => ({ default: appEn }) },
      'zh-CN': { common: emptyLoader, app: async () => ({ default: appZh }) },
      'zh-Hant': { common: emptyLoader },
      'ko-KR': { common: emptyLoader },
      'tr-TR': { common: emptyLoader },
      ar: { common: emptyLoader }
    });

    // 非 HTTP 上下文下，无参数错误保留静态 displayKey，带参数错误回退 displayMessage=undefined 不泄露 {{fields}}
    const outsideStatic = createToolSecretUserError({
      message: 'Tool secret is not configured',
      displayKey: i18nT('app:tool_secret_error_not_configured')
    });
    expect(outsideStatic.displayMessage).toBe('app:tool_secret_error_not_configured');
    const outsideParam = createToolSecretUserError({
      message: 'Missing required secret fields: apiKey',
      displayKey: i18nT('app:tool_secret_error_missing_fields'),
      params: { fields: 'apiKey' }
    });
    expect(outsideParam.displayMessage).toBeUndefined();

    // zh-CN 请求上下文下按语言请求头翻译并正确插值
    const zhHttp = httpObjects({ 'x-fastgpt-language': 'zh-CN' });
    await run(zhHttp, () => {
      expect(
        translateApiMessageWithParams({
          message: 'app:tool_secret_error_missing_fields',
          res: zhHttp.res,
          params: {
            fields: 'apiKey, token'
          }
        })
      ).toBe('缺少必填密钥字段：apiKey, token');
      const err = createToolSecretUserError({
        message: 'Missing required secret fields: apiKey, token',
        displayKey: i18nT('app:tool_secret_error_missing_fields'),
        params: { fields: 'apiKey, token' }
      });
      jsonRes(zhHttp.res, { error: err });
      expect(zhHttp.res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '缺少必填密钥字段：apiKey, token'
        })
      );
    });
  });
});
