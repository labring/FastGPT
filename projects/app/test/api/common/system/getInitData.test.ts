import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import handler from '@/pages/api/common/system/getInitData';
import { Call } from '@test/utils/request';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import * as providerMetadata from '@fastgpt/service/core/ai/model/provider/controller';
import { FastGPTFeConfigsSchema } from '@fastgpt/global/common/system/types';
import {
  GetSystemInitDataResponseSchema,
  type GetSystemInitDataResponse
} from '@fastgpt/global/openapi/common/system/api';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { serviceEnv } from '@fastgpt/service/env';
import { postHealth } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import { isDatasetMediaParseInlineMode } from '@fastgpt/service/core/dataset/mediaParse';
import { appEnv } from '@/env';

const mocks = vi.hoisted(() => ({
  postHealth: vi.fn(),
  getClientConfig: vi.fn((_options?: { requestOrigins?: readonly string[] }) => ({
    feConfigs: global.feConfigs,
    version: global.systemInitBufferId
  }))
}));

vi.mock('@fastgpt/service/common/system/systemInstanceConfig/service', () => ({
  systemInstanceConfig: {
    get: () => getSystemInstanceConfig(),
    getClientConfig: (options?: { requestOrigins?: readonly string[] }) =>
      mocks.getClientConfig(options)
  }
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/thirdProvider/fastgptPro/api')>()),
  postHealth: mocks.postHealth
}));

const originalShowRunDetail = serviceEnv.AUXILIARY_GENERATION_SHOW_RUN_DETAIL;
const originalProUrl = serviceEnv.PRO_URL;
const originalShowGit = appEnv.SHOW_GIT;

const setShowRunDetail = (value: typeof serviceEnv.AUXILIARY_GENERATION_SHOW_RUN_DETAIL) => {
  Reflect.set(serviceEnv, 'AUXILIARY_GENERATION_SHOW_RUN_DETAIL', value);
};
const setProUrl = (value: typeof serviceEnv.PRO_URL) => {
  Reflect.set(serviceEnv, 'PRO_URL', value);
};
const setShowGit = (value: typeof appEnv.SHOW_GIT) => {
  Reflect.set(appEnv, 'SHOW_GIT', value);
};

// 公开字段和值只维护一份；精确响应断言同时验证保留值和顶层、嵌套字段过滤。
const publicConfig = {
  systemTitle: 'Custom FastGPT',
  systemDescription: 'Custom site description for anonymous pages',
  favicon: '/custom.ico',
  scripts: [{ src: 'https://analytics.example.com/script.js' }],
  isPlus: true,
  login_method: ['email', 'phone'],
  find_password_method: ['email'],
  loginGuideDocUrl: 'https://docs.example.com/login',
  docUrl: 'https://docs.example.com/',
  chineseRedirectUrl: 'https://cn.example.com',
  wecomLoginAutoRedirect: false,
  sso: {
    icon: '/sso.svg',
    title: 'Company SSO',
    enabled: true,
    autoLogin: true,
    disablePasswordForSsoUsers: true
  },
  oauth: {
    github: 'github-client',
    google: 'google-client',
    wechat: 'wechat-app',
    wecom: true,
    microsoft: {
      clientId: 'microsoft-client',
      tenantId: 'company-tenant'
    }
  },
  limit: { uploadFileMaxAmount: 7, uploadFileMaxSize: 32 },
  show_compliance_copywriting: true,
  enable_team_model: true,
  agentSandboxPreviewEnabled: false
} satisfies NonNullable<GetSystemInitDataResponse['feConfigs']>;

const auth = {
  userId: 'user-1',
  teamId: 'team-1',
  tmbId: 'member-1',
  appId: '',
  authType: AuthUserTypeEnum.token,
  sourceName: undefined,
  apikey: '',
  isRoot: false,
  sessionId: 'session-1'
};

const expectedAuthenticatedConfig = () => ({
  ...structuredClone(publicConfig),
  limit: { ...publicConfig.limit, workflowParallelRunMaxConcurrency: 20, maxFolderDepth: 4 },
  show_pay: true,
  payConfig: { wx: true, alipay: true },
  payFormUrl: 'https://pay.example.com',
  teamMode: 'sync',
  chineseRedirectUrl: appEnv.CHINESE_IP_REDIRECT_URL,
  show_git: true,
  showAuxiliaryGenerationRunDetail: false,
  datasetMediaInlineBase64: isDatasetMediaParseInlineMode()
});

const channel = {
  channelId: 1,
  name: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
  avatar: 'model/openai',
  website: 'https://openai.example.com'
};

describe('getInitData anonymous configuration filtering', () => {
  let originalSsoHandler: typeof global.getSsoConfiguredHandler;
  beforeEach(() => {
    originalSsoHandler = global.getSsoConfiguredHandler;
    global.getSsoConfiguredHandler = () => true;
    vi.clearAllMocks();
    mocks.getClientConfig.mockImplementation(() => ({
      feConfigs: global.feConfigs,
      version: global.systemInitBufferId
    }));
    setShowRunDetail(false);
    setProUrl(undefined);
    setShowGit(false);
    global.systemInitBufferId = 'config-1';
    global.systemVersion = '4.17.3';
    getSystemInstanceConfig().proEnv.ssoUrl = 'https://sso.internal.example.com';
    global.aiproxyChannelsCache = [channel];
    getSystemInstanceConfig().commercial.subPlans = { extraDatasetSize: { price: 4 } };
    global.feConfigs = {
      ...structuredClone(publicConfig),
      sso: {
        ...publicConfig.sso,
        clientSecret: 'private-sso-secret'
      },
      oauth: {
        ...publicConfig.oauth,
        clientSecret: 'private-oauth-secret',
        microsoft: {
          ...publicConfig.oauth.microsoft,
          clientSecret: 'private-microsoft-secret'
        }
      },
      limit: {
        ...publicConfig.limit,
        workflowParallelRunMaxConcurrency: 20,
        maxFolderDepth: 4,
        privateLimit: 'private-limit'
      },
      show_pay: true,
      payConfig: { wx: true, alipay: true },
      payFormUrl: 'https://pay.example.com',
      teamMode: 'sync',
      futurePrivateField: 'private-future-config'
    } as typeof global.feConfigs;
  });

  afterEach(() => {
    global.getSsoConfiguredHandler = originalSsoHandler;
    setShowRunDetail(originalShowRunDetail);
    setProUrl(originalProUrl);
    setShowGit(originalShowGit);
    vi.restoreAllMocks();
  });

  it('projects public fields without leaking private or unknown nested fields', async () => {
    const privateFields = Object.keys(FastGPTFeConfigsSchema.shape).filter(
      (key) => !Object.keys(publicConfig).includes(key)
    );
    global.feConfigs = {
      ...global.feConfigs,
      ...Object.fromEntries(privateFields.map((key) => [key, `private-${key}`]))
    };
    const originalConfig = structuredClone(global.feConfigs);
    const { code, data } = await Call(handler, { headers: {} });

    expect(code).toBe(200);
    expect(data).toEqual({
      bufferId: 'unAuth_v14_sso_1_config-1',
      feConfigs: publicConfig
    });
    expect(global.feConfigs).toEqual(originalConfig);
  });

  it.each([false, true])(
    'returns environment detail switch %s only to members regardless of stored config',
    async (enabled) => {
      setShowRunDetail(enabled);
      global.feConfigs.showAuxiliaryGenerationRunDetail = !enabled;
      const originalConfig = structuredClone(global.feConfigs);
      for (const bufferId of [undefined, 'config-1']) {
        const { code, data } = await Call(handler, { auth, headers: {}, query: { bufferId } });
        expect(code).toBe(200);
        expect(data.feConfigs.showAuxiliaryGenerationRunDetail).toBe(enabled);
      }
      const { data } = await Call(handler, { headers: {} });
      expect(data.feConfigs).not.toHaveProperty('showAuxiliaryGenerationRunDetail');
      expect(global.feConfigs).toEqual(originalConfig);
    }
  );

  it('exposes datasetMediaInlineBase64 only to authenticated Pro members and hides it from anonymous or non-Pro requests', async () => {
    const expectedInlineMode = isDatasetMediaParseInlineMode();
    for (const bufferId of [undefined, 'config-1']) {
      const { code, data } = await Call(handler, { auth, headers: {}, query: { bufferId } });
      expect(code).toBe(200);
      expect(data.feConfigs.datasetMediaInlineBase64).toBe(expectedInlineMode);
    }

    const anonymous = await Call(handler, { headers: {} });
    expect(anonymous.code).toBe(200);
    expect(anonymous.data.feConfigs).not.toHaveProperty('datasetMediaInlineBase64');

    global.feConfigs = {
      ...global.feConfigs,
      isPlus: false,
      datasetMediaInlineBase64: true
    } as typeof global.feConfigs;
    const communityAuth = await Call(handler, { auth, headers: {} });
    expect(communityAuth.code).toBe(200);
    expect(communityAuth.data.feConfigs).not.toHaveProperty('datasetMediaInlineBase64');
  });

  it('returns complete configuration when an authenticated member has an anonymous cache', async () => {
    const { code, data } = await Call(handler, {
      auth,
      headers: {},
      query: { bufferId: 'unAuth_v14_sso_1_config-1' }
    });

    expect(code).toBe(200);
    expect(data).toEqual({
      bufferId: 'config-1',
      feConfigs: expectedAuthenticatedConfig(),
      subPlans: serviceEnv.PRO_URL ? getSystemInstanceConfig().commercial.subPlans : undefined,
      systemVersion: '4.17.3'
    });
  });

  it('preserves the authenticated cache-hit response', async () => {
    const { data } = await Call(handler, { auth, headers: {}, query: { bufferId: 'config-1' } });

    expect(data).toEqual({
      bufferId: 'config-1',
      feConfigs: expectedAuthenticatedConfig(),
      systemVersion: '4.17.3'
    });
  });

  it('uses fresh Pro capabilities on authenticated requests, including cache hits', async () => {
    setProUrl('http://127.0.0.1:3001');
    const capabilities = {
      show_workorder: false,
      show_enterprise_auth: true,
      showWecomConfig: false
    };
    Object.assign(global.feConfigs, {
      show_git: false,
      show_workorder: true,
      show_enterprise_auth: false,
      showWecomConfig: true
    });
    const before = structuredClone(global.feConfigs);
    vi.mocked(postHealth)
      .mockResolvedValueOnce({ data: 'success', auth: true, frontendCapabilities: capabilities })
      .mockResolvedValueOnce({
        data: 'success',
        auth: true,
        frontendCapabilities: {
          show_workorder: true,
          show_enterprise_auth: false,
          showWecomConfig: true
        }
      });

    const first = await Call(handler, { auth, headers: {} });
    const cached = await Call(handler, { auth, headers: {}, query: { bufferId: 'config-1' } });

    expect(first.data.feConfigs).toMatchObject(capabilities);
    expect(first.data.feConfigs.show_git).toBe(false);
    expect(cached.data.feConfigs).toMatchObject({
      show_git: false,
      show_workorder: true,
      show_enterprise_auth: false,
      showWecomConfig: true
    });
    expect(postHealth).toHaveBeenCalledTimes(2);
    expect(postHealth).toHaveBeenCalledWith({ timeout: 1500 });
    expect(global.feConfigs).toEqual(before);
  });

  it('does not request Pro for anonymous sessions or a community deployment', async () => {
    setProUrl('http://127.0.0.1:3001');
    await Call(handler, { headers: {} });
    expect(postHealth).not.toHaveBeenCalled();

    setProUrl(undefined);
    global.feConfigs.show_git = true;
    const response = await Call(handler, { auth, headers: {} });
    expect(response.data.feConfigs.show_git).toBe(true);
    expect(postHealth).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'uses App SHOW_GIT=%s without an active license or reachable Pro',
    async (enabled) => {
      setProUrl('https://pro.example.com');
      setShowGit(enabled);
      global.feConfigs.isPlus = false;
      global.feConfigs.show_git = !enabled;
      vi.mocked(postHealth).mockRejectedValue(new Error('unavailable'));

      for (const bufferId of [undefined, 'config-1']) {
        const result = await Call(handler, { auth, headers: {}, query: { bufferId } });
        expect(result.code).toBe(200);
        expect(result.data.feConfigs.show_git).toBe(enabled);
      }
    }
  );

  it.each([
    { name: 'connection failure', failure: new Error('unavailable') },
    { name: 'timeout', failure: Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }) },
    {
      name: 'malformed data',
      response: { data: 'success', auth: true, frontendCapabilities: { show_git: true } }
    },
    {
      name: 'unexpected extra field',
      response: {
        data: 'success',
        auth: true,
        frontendCapabilities: {
          show_workorder: true,
          show_enterprise_auth: true,
          showWecomConfig: true,
          secret: 'ignored'
        }
      }
    },
    { name: 'missing authentication', response: { data: 'success' } }
  ])('disables all Pro display capabilities on $name', async ({ failure, response }) => {
    setProUrl('http://127.0.0.1:3001');
    Object.assign(global.feConfigs, {
      show_git: true,
      show_workorder: true,
      show_enterprise_auth: true,
      showWecomConfig: true
    });
    if (failure) vi.mocked(postHealth).mockRejectedValueOnce(failure);
    else mocks.postHealth.mockResolvedValueOnce(response);

    const result = await Call(handler, { auth, headers: {} });
    expect(result.code).toBe(200);
    expect(result.data.feConfigs).toMatchObject({
      show_git: false,
      show_workorder: false,
      show_enterprise_auth: false,
      showWecomConfig: false
    });
  });

  it.each([
    'unAuth_config-1',
    'unAuth_v2_config-1',
    'unAuth_v3_chat_config-1',
    'config-1',
    'unAuth_v4_chat_config-1',
    'unAuth_v5_config-1',
    'unAuth_v8_config-1',
    'unAuth_v9_config-old',
    'unAuth_v10_sso_1_config-1',
    'unAuth_v11_sso_1_config-1',
    'unAuth_v12_sso_1_config-1',
    'unAuth_v12_sso_1_unknown_config-1',
    'unAuth_v4_share_config-1'
  ])('refreshes stale or authenticated cache %s with filtered data', async (bufferId) => {
    const { data } = await Call(handler, { headers: {}, query: { bufferId } });

    expect(data.bufferId).toBe('unAuth_v14_sso_1_config-1');
    expect(data.feConfigs).toEqual(publicConfig);
  });

  it('retains the anonymous cache-hit response only for the current policy version', async () => {
    const { data } = await Call(handler, {
      headers: {},
      query: { bufferId: 'unAuth_v14_sso_1_config-1' }
    });

    expect(data).toEqual({ bufferId: 'unAuth_v14_sso_1_config-1' });
  });

  it.each([
    undefined,
    'https://app.example.com/price',
    'https://app.example.com/fastai/price',
    'https://app.example.com/zh-CN/price',
    'https://app.example.com/fastai/zh-CN/price',
    'https://app.example.com/login?next=/price',
    'invalid referer'
  ])(
    'returns explicitly requested plans on an anonymous cache hit independently of Referer %s',
    async (referer) => {
      const { data } = await Call(handler, {
        headers: { referer },
        query: { bufferId: 'unAuth_v14_sso_1_config-1', includeSubPlans: 'true' }
      });
      expect(data).toEqual({
        bufferId: 'unAuth_v14_sso_1_config-1',
        subPlans: serviceEnv.PRO_URL ? getSystemInstanceConfig().commercial.subPlans : undefined
      });
    }
  );

  it.each([undefined, ''])(
    'returns filtered data without treating an absent system version %s as a cache hit',
    async (systemBufferId) => {
      global.systemInitBufferId = systemBufferId;
      const { data } = await Call(handler, { headers: {}, query: { bufferId: '' } });

      expect(data.bufferId).toBe('');
      expect(data.feConfigs).toEqual(publicConfig);
    }
  );

  it.each([
    {
      name: 'missing optional login and sandbox settings',
      config: { limit: { uploadFileMaxAmount: 3, uploadFileMaxSize: 16 } }
    },
    {
      name: 'false, zero and empty nested settings without Microsoft',
      config: {
        systemDescription: '',
        limit: { uploadFileMaxAmount: 0, uploadFileMaxSize: 0 },
        isPlus: false,
        wecomLoginAutoRedirect: false,
        show_compliance_copywriting: false,
        oauth: { wecom: false },
        sso: {}
      }
    }
  ])('preserves $name', async ({ config }) => {
    global.feConfigs = config;
    global.getSsoConfiguredHandler = () => false;
    const { code, data } = await Call(handler, { headers: {} });
    expect(code).toBe(200);
    expect(data.feConfigs).toEqual({
      ...config,
      ...('sso' in config && { sso: { ...config.sso, enabled: false } })
    });
  });

  it('treats an expired session as anonymous without exposing complete configuration', async () => {
    vi.mocked(authCert).mockRejectedValueOnce(new Error('Session expired'));
    const { data } = await Call(handler, {
      auth,
      headers: { referer: 'https://app.example.com/login' }
    });

    expect(data.bufferId).toBe('unAuth_v14_sso_1_config-1');
    expect(data.feConfigs).not.toHaveProperty('payConfig');
  });

  it('does not depend on channel metadata even when the provider cache is unavailable', async () => {
    const readMetadata = vi
      .spyOn(providerMetadata, 'getModelProviderMetadata')
      .mockImplementation(() => {
        throw new Error('Provider metadata unavailable');
      });
    const response = await Call(handler, { auth, headers: {} });

    expect(response.code).toBe(200);
    expect(response.data).not.toHaveProperty('aiproxyChannels');
    expect(readMetadata).not.toHaveBeenCalled();
  });

  it('rejects malformed query input before authentication', async () => {
    const invalidQuery = await Call(handler, { headers: {}, query: { bufferId: ['config-1'] } });

    expect(invalidQuery.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(authCert).not.toHaveBeenCalled();
  });

  it.each([
    'https://app.example.com/price',
    'https://app.example.com/login?next=/price',
    'https://app.example.com/price-extra',
    'invalid referer'
  ])('does not infer a plans request from Referer: %s', async (referer) => {
    const { data } = await Call(handler, { headers: { referer } });
    expect(data.feConfigs).toEqual(publicConfig);
    expect(data).not.toHaveProperty('subPlans');
  });
  it('includes explicitly requested plans for an authenticated cache hit without Referer', async () => {
    const { data } = await Call(handler, {
      auth,
      headers: {},
      query: { bufferId: 'config-1', includeSubPlans: true }
    });
    expect(data.subPlans).toEqual(
      serviceEnv.PRO_URL ? getSystemInstanceConfig().commercial.subPlans : undefined
    );
  });

  it.each([true, 'true', '1'])(
    'returns public plans on an anonymous cache miss for includeSubPlans=%s without exposing login-only config',
    async (includeSubPlans) => {
      const { data } = await Call(handler, { headers: {}, query: { includeSubPlans } });
      expect(data).toEqual({
        bufferId: 'unAuth_v14_sso_1_config-1',
        feConfigs: publicConfig,
        subPlans: serviceEnv.PRO_URL ? getSystemInstanceConfig().commercial.subPlans : undefined
      });
      expect(data.feConfigs).not.toHaveProperty('payConfig');
      expect(data.feConfigs.sso).not.toHaveProperty('url');
    }
  );

  it.each([false, 'false', '0'])(
    'does not include anonymous plans for includeSubPlans=%s',
    async (includeSubPlans) => {
      const { data } = await Call(handler, { headers: {}, query: { includeSubPlans } });
      expect(data).not.toHaveProperty('subPlans');
    }
  );

  it('rejects an invalid plans flag before authentication', async () => {
    const response = await Call(handler, {
      headers: {},
      query: { includeSubPlans: ['true'] }
    });
    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(authCert).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'derives the SSO capability and keeps the root address exclusively on the server for authenticated=%s',
    async (authenticated) => {
      const original = structuredClone(global.feConfigs.sso);
      const { data } = await Call(handler, { headers: {}, ...(authenticated && { auth }) });
      expect(data.feConfigs.sso).toEqual(publicConfig.sso);
      expect(JSON.stringify(data)).not.toContain('sso.internal.example.com');
      expect(global.feConfigs.sso).toEqual(original);
    }
  );

  it('reports unavailable SSO even when stored display and password-policy switches are enabled', async () => {
    global.feConfigs.sso = {
      enabled: true,
      autoLogin: true,
      disablePasswordForSsoUsers: true
    } as typeof global.feConfigs.sso;
    global.getSsoConfiguredHandler = () => false;
    const { data } = await Call(handler, { headers: {} });
    expect(data.feConfigs.sso).toEqual({
      enabled: false,
      autoLogin: true,
      disablePasswordForSsoUsers: true
    });
  });

  it('refreshes an anonymous cache when Pro SSO changes or becomes unavailable', async () => {
    getSystemInstanceConfig().proEnv.ssoUrl = '';
    const enabled = await Call(handler, { headers: {} });
    expect(enabled.data.feConfigs.sso.enabled).toBe(true);

    getSystemInstanceConfig().proEnv.ssoUrl = 'http://legacy.invalid';
    global.getSsoConfiguredHandler = () => false;
    const disabled = await Call(handler, {
      headers: {},
      query: { bufferId: enabled.data.bufferId }
    });
    expect(disabled.data.feConfigs.sso.enabled).toBe(false);
    expect(disabled.data.bufferId).not.toBe(enabled.data.bufferId);

    global.getSsoConfiguredHandler = () => {
      throw new Error('private-token');
    };
    const unavailable = await Call(handler, {
      headers: {},
      query: { bufferId: disabled.data.bufferId }
    });
    expect(unavailable.code).toBe(200);
    expect(unavailable.data.feConfigs.sso.enabled).toBe(false);
    expect(unavailable.data.bufferId).not.toBe(disabled.data.bufferId);

    global.getSsoConfiguredHandler = () => true;
    const recovered = await Call(handler, {
      headers: {},
      query: { bufferId: unavailable.data.bufferId }
    });
    expect(recovered.data.feConfigs.sso.enabled).toBe(true);
    expect(recovered.data.bufferId).toBe(enabled.data.bufferId);
  });

  it.each([false, true])(
    'removes legacy sandbox config for authenticated=%s without mutating global state',
    async (authenticated) => {
      global.feConfigs.agentSandboxProxyUrl = 'wss://private-proxy.example.com';
      global.feConfigs.fileUrlWhitelist = ['private.internal'];
      global.feConfigs.evalFileMaxLines = 99;
      Object.assign(global.feConfigs, {
        accountCancellation: { enabled: true, secret: 'private' }
      });
      Object.assign(global.feConfigs, {
        accountVerification: {
          accountCancellation: { emailCode: true, secret: 'private' },
          secret: 'private'
        }
      });
      Object.assign(global.feConfigs, {
        customDomain: {
          enable: true,
          kc: { aliyun: 'private' },
          domain: { aliyun: 'public.example.com', secret: 'private' }
        }
      });
      Object.assign(global.feConfigs, { payConfig: { wx: true, secret: 'private' } });
      Object.assign(global.feConfigs, {
        navbarItems: [
          { id: 'link', name: 'link', avatar: '', url: '/price', isActive: true, secret: 'private' }
        ]
      });
      Object.assign(global.feConfigs, {
        externalProviderWorkflowVariables: [
          { name: 'var', key: 'var', intro: '', isOpen: true, secret: 'private' }
        ]
      });
      global.feConfigs.limit = { ...global.feConfigs.limit, agentSandboxMaxFileBytes: 1024 };
      const originalConfig = structuredClone(global.feConfigs);
      const { data } = await Call(handler, { headers: {}, ...(authenticated && { auth }) });
      for (const key of [
        'agentSandboxProxyUrl',
        'fileUrlWhitelist',
        'evalFileMaxLines',
        'futurePrivateField'
      ]) {
        expect(data.feConfigs).not.toHaveProperty(key);
      }
      expect(JSON.stringify(data.feConfigs)).not.toContain('private');
      if (authenticated) {
        expect(data.feConfigs.accountCancellation).toEqual({ enabled: true });
        expect(data.feConfigs.customDomain).toEqual({
          enable: true,
          domain: { aliyun: 'public.example.com' }
        });
        expect(data.feConfigs.externalProviderWorkflowVariables[0].key).toBe('var');
      }
      expect(data.feConfigs.limit ?? {}).not.toHaveProperty('agentSandboxMaxFileBytes');
      expect(global.feConfigs).toEqual(originalConfig);
    }
  );

  it.each(['title', 'limit'] as const)(
    'omits an invalid public %s projection without blocking the repair UI or changing stored values',
    async (field) => {
      if (field === 'title') Reflect.set(global.feConfigs, 'systemTitle', 123);
      else global.feConfigs.limit.uploadFileMaxSize = Number.NaN;
      const original = structuredClone(global.feConfigs);
      const result = await Call(handler, { auth, headers: {} });

      expect(result.code).toBe(200);
      expect(result.data.feConfigs).not.toHaveProperty(field === 'title' ? 'systemTitle' : 'limit');
      expect(result.data.feConfigs.systemDescription).toBe(publicConfig.systemDescription);
      expect(JSON.stringify(result.data)).not.toContain('private');
      expect(global.feConfigs).toEqual(original);
    }
  );

  it('omits invalid public plans without changing the stored configuration', async () => {
    const config = getSystemInstanceConfig();
    const previous = config.commercial.subPlans;
    setProUrl('http://127.0.0.1:3001');
    const invalid = { extraDatasetSize: { price: Number.NaN } };
    config.commercial.subPlans = invalid;
    try {
      const response = await Call(handler, { auth, headers: {} });
      expect(response.code).toBe(200);
      expect(response.data).not.toHaveProperty('subPlans');
      expect(config.commercial.subPlans).toBe(invalid);
    } finally {
      config.commercial.subPlans = previous;
    }
  });

  it('still reports response invariants outside configuration as internal errors', async () => {
    const previous = global.systemVersion;
    Reflect.set(global, 'systemVersion', 123);
    try {
      const response = await Call(handler, { auth, headers: {} });
      expect(response.code).toBe(500);
    } finally {
      global.systemVersion = previous;
    }
  });

  it('snapshots feConfigs, subPlans and bufferId atomically when config rotates during async auth', async () => {
    setProUrl('https://pro.example.com');
    global.systemInitBufferId = 'config-v1';
    global.feConfigs = { ...global.feConfigs, systemTitle: 'Old Title' };
    getSystemInstanceConfig().commercial.subPlans = { extraDatasetSize: { price: 4 } };

    vi.mocked(authCert).mockImplementationOnce(async () => {
      // 模拟异步鉴权期间 initSystemConfig 原子切换到了新配置与新 bufferId
      global.feConfigs = { ...global.feConfigs, systemTitle: 'New Title' };
      getSystemInstanceConfig().commercial.subPlans = { extraDatasetSize: { price: 9 } };
      global.systemInitBufferId = 'config-v2';
      throw new Error('Anonymous visitor');
    });

    const first = await Call(handler, {
      headers: {},
      query: { includeSubPlans: true }
    });
    expect(first.code).toBe(200);
    expect(first.data.bufferId).toBe('unAuth_v14_sso_1_config-v2');
    expect(first.data.feConfigs?.systemTitle).toBe('New Title');
    expect(first.data.subPlans).toEqual({ extraDatasetSize: { price: 9 } });
  });

  it('downgrades legacy sync teamMode to single when Pro reports SSO is not configured', async () => {
    global.feConfigs = {
      ...global.feConfigs,
      teamMode: 'sync'
    };
    global.getSsoConfiguredHandler = () => false;

    const { code, data } = await Call(handler, { auth, headers: {} });
    expect(code).toBe(200);
    expect(data.feConfigs?.teamMode).toBe('single');
    expect(data.feConfigs).not.toHaveProperty('register_method');
  });

  it.each([
    { teamMode: 'sync' as const, ssoConfigured: true },
    { teamMode: 'sync' as const, ssoConfigured: false },
    { teamMode: 'multi' as const, ssoConfigured: true },
    { teamMode: 'single' as const, ssoConfigured: true }
  ])(
    'omits deprecated register_method for anonymous and authenticated getInitData even when legacy snapshot still contains it (teamMode=$teamMode, ssoConfigured=$ssoConfigured)',
    async ({ teamMode, ssoConfigured }) => {
      global.feConfigs = {
        ...global.feConfigs,
        teamMode,
        // 即使历史快照残留旧注册渠道，响应也不再输出已弃用的 register_method。
        register_method: ['email', 'phone']
      };
      global.getSsoConfiguredHandler = () => ssoConfigured;

      const anonymous = await Call(handler, { headers: {} });
      expect(anonymous.code).toBe(200);
      expect(anonymous.data.feConfigs).not.toHaveProperty('register_method');
      expect(anonymous.data.feConfigs?.login_method).toEqual(publicConfig.login_method);

      const authenticated = await Call(handler, { auth, headers: {} });
      expect(authenticated.code).toBe(200);
      expect(authenticated.data.feConfigs).not.toHaveProperty('register_method');
    }
  );

  it('keeps GetSystemInitDataResponseSchema backward-compatible with legacy payloads carrying deprecated register_method', () => {
    const parsed = GetSystemInitDataResponseSchema.safeParse({
      bufferId: 'legacy-buffer',
      feConfigs: {
        ...publicConfig,
        register_method: ['email', 'phone', 'sync']
      }
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.feConfigs?.register_method).toEqual(['email', 'phone', 'sync']);
    }
  });

  it.each([true, false])(
    'hides allowMemberEditName=%s from anonymous getInitData and exposes it to authenticated sessions',
    async (allowMemberEditName) => {
      global.feConfigs = { ...global.feConfigs, allowMemberEditName };

      const anonymous = await Call(handler, { headers: {} });
      expect(anonymous.code).toBe(200);
      expect(anonymous.data.feConfigs).not.toHaveProperty('allowMemberEditName');

      const authenticated = await Call(handler, { auth, headers: {} });
      expect(authenticated.code).toBe(200);
      expect(authenticated.data.feConfigs?.allowMemberEditName).toBe(allowMemberEditName);
    }
  );

  it('exposes request-aware agentSandboxPreviewEnabled via single-point getClientConfig without mutating global.feConfigs', async () => {
    const actualService = await vi.importActual<
      typeof import('@fastgpt/service/common/system/systemInstanceConfig/service')
    >('@fastgpt/service/common/system/systemInstanceConfig/service');
    mocks.getClientConfig.mockImplementation((options?: { requestOrigins?: readonly string[] }) =>
      actualService.systemInstanceConfig.getClientConfig(options)
    );
    const config = getSystemInstanceConfig();
    const prev = [
      config.subservice.agentSandbox.enabled,
      config.subservice.agentSandbox.proxy.previewUrl,
      config.site.publicUrl
    ] as const;
    onTestFinished(() => {
      [
        config.subservice.agentSandbox.enabled,
        config.subservice.agentSandbox.proxy.previewUrl,
        config.site.publicUrl
      ] = prev;
    });
    const originalGlobalFeConfigs = structuredClone(global.feConfigs);
    config.subservice.agentSandbox.enabled = true;
    config.subservice.agentSandbox.proxy.previewUrl = 'https://sandbox.example.com/sub';
    config.site.publicUrl = 'https://app.example.com';

    const anonCross = await Call(handler, { headers: { host: 'app.example.com' } });
    expect(anonCross.data.feConfigs?.agentSandboxPreviewEnabled).toBe(true);
    expect(anonCross.data.bufferId).toMatch(/^unAuth_v14_sso_1_/);

    const anonSame = await Call(handler, {
      headers: { host: 'sandbox.example.com' },
      query: { bufferId: anonCross.data.bufferId }
    });
    expect(anonSame.data.feConfigs?.agentSandboxPreviewEnabled).toBe(false);
    expect(anonSame.data.bufferId).not.toBe(anonCross.data.bufferId);
    const anonSameHit = await Call(handler, {
      headers: { host: 'sandbox.example.com' },
      query: { bufferId: anonSame.data.bufferId }
    });
    expect(anonSameHit.data).toEqual({ bufferId: anonSame.data.bufferId });

    const authCross = await Call(handler, { auth, headers: { host: 'app.example.com' } });
    const authSame = await Call(handler, { auth, headers: { host: 'sandbox.example.com' } });
    expect(authCross.data.feConfigs?.agentSandboxPreviewEnabled).toBe(true);
    expect(authSame.data.feConfigs?.agentSandboxPreviewEnabled).toBe(false);
    expect(authSame.data.bufferId).not.toBe(authCross.data.bufferId);

    config.site.publicUrl = '';
    const unconfiguredSite = await Call(handler, { headers: { host: 'app.example.com' } });
    expect(unconfiguredSite.data.feConfigs?.agentSandboxPreviewEnabled).toBe(false);
    expect(global.feConfigs).toEqual(originalGlobalFeConfigs);
  });
});
