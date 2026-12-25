import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  parseDomainOverrides,
  resolveSystemInstanceConfig
} from '@fastgpt/global/common/system/config/schema';
import { filterDomainDataByEdition } from '@fastgpt/global/common/system/config/permission';
import type { SystemInstanceConfigDomainKey } from '@fastgpt/global/common/system/config/schema';

const mocks = vi.hoisted(() => ({
  isPro: false,
  teamMode: 'multi' as 'single' | 'multi' | 'sync',
  enableSaasAdminConfig: false,
  login2faEnabled: false,
  enableSangforAdminConfig: false,
  save: undefined as undefined | ((data: any) => Promise<unknown>),
  update: vi.fn(),
  patch: vi.fn(),
  pageSave: undefined as undefined | (() => Promise<void>),
  switchRows: new Map<string, { isChecked: boolean; onChange: (checked: boolean) => void }>(),
  selectLists: [] as Array<Array<{ label: string; value: string }>>,
  formLabels: [] as string[],
  resourceOverrides: {},
  authOverrides: {} as Record<string, unknown>,
  authSecretKeys: new Set<string>(),
  featureOverrides: {} as Record<string, unknown>,
  providersOverrides: {} as Record<string, unknown>
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: {
      isProService: mocks.isPro,
      teamMode: mocks.teamMode,
      enableSaasAdminConfig: mocks.enableSaasAdminConfig,
      login2faEnabled: mocks.login2faEnabled,
      enableSangforAdminConfig: mocks.enableSangforAdminConfig
    }
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/web/common/system/useDomainConfig', () => ({
  useDomainConfig: (domain: SystemInstanceConfigDomainKey) => ({
    revision: 1,
    isSecretConfigured: (path: string) => domain === 'auth' && mocks.authSecretKeys.has(path),
    isLoading: false,
    overrides:
      domain === 'auth'
        ? mocks.authOverrides
        : domain === 'providers'
          ? mocks.providersOverrides
          : {},
    effectiveConfig: filterDomainDataByEdition({
      domain,
      data: resolveSystemInstanceConfig(
        {
          resource: mocks.resourceOverrides,
          auth: mocks.authOverrides as any,
          feature: mocks.featureOverrides as any,
          providers: mocks.providersOverrides as any
        },
        { strict: false }
      )[domain],
      edition: mocks.isPro ? 'pro' : 'community'
    }),
    refetch: vi.fn(),
    patchConfig: mocks.patch
  }),
  updateDomainConfigApi: mocks.update
}));
vi.mock('@/pageComponents/admin/settings/AdminSecretInput', () => ({ default: () => null }));
vi.mock('@/web/common/system/useAdminConfigSaveRequest', () => ({
  useAdminConfigSaveRequest: (save: (data: any) => Promise<unknown>) => {
    mocks.save = save;
    return { runAsync: save, loading: false };
  }
}));

// 仅替换布局与输入外观；表单 Hook、权限规则、提交组装和深合并使用真实实现。
vi.mock('@chakra-ui/react', () => {
  const element = ({ children }: { children?: React.ReactNode }) => children;
  return {
    SimpleGrid: element,
    Box: element,
    Icon: () => null,
    Flex: element,
    HStack: element,
    Button: element,
    Tag: element,
    Input: () => null,
    Switch: () => null,
    Textarea: () => null,
    Text: element,
    NumberInput: element,
    NumberInputField: () => null,
    NumberInputStepper: element,
    NumberIncrementStepper: () => null,
    NumberDecrementStepper: () => null,
    useToast: () => ({ toast: vi.fn() })
  };
});
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({ list }: { list?: Array<{ label: string; value: string }> }) => {
    if (list) mocks.selectLists.push(list);
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger }: any) => Trigger
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingPage', () => ({
  default: ({
    children,
    tocItems,
    onSave
  }: {
    children: React.ReactNode;
    tocItems: unknown;
    onSave: () => Promise<void>;
  }) => {
    mocks.pageSave = onSave;
    return React.createElement('main', { 'data-toc': JSON.stringify(tocItems) }, children);
  }
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingSection', () => ({
  default: ({ children, id }: { children: React.ReactNode; id: string }) =>
    React.createElement('section', { id }, children)
}));
vi.mock('@/pageComponents/admin/settings/AdminFormItem', () => ({
  default: ({ children, label }: { children: React.ReactNode; label: string }) => {
    mocks.formLabels.push(label);
    return children;
  }
}));
vi.mock('@/pageComponents/admin/settings/AdminSwitchRow', () => ({
  default: (props: { label: string; isChecked: boolean; onChange: (checked: boolean) => void }) => {
    mocks.switchRows.set(props.label, props);
    return null;
  }
}));

import CoreSettings from '@/pageComponents/admin/settings/core';
import AuthSettings from '@/pageComponents/admin/settings/auth';
import LimitsSettings from '@/pageComponents/admin/settings/limits';
import SecuritySettings from '@/pageComponents/admin/settings/security';
import FeatureSettings from '@/pageComponents/admin/settings/feature';

describe('configuration form edition boundary', () => {
  beforeEach(() => {
    mocks.isPro = false;
    mocks.teamMode = 'multi';
    mocks.enableSaasAdminConfig = false;
    mocks.login2faEnabled = false;
    mocks.enableSangforAdminConfig = false;
    mocks.resourceOverrides = {};
    mocks.authOverrides = {};
    mocks.authSecretKeys = new Set<string>();
    mocks.featureOverrides = {};
    mocks.providersOverrides = {};
    mocks.patch.mockReset().mockResolvedValue(undefined);
    mocks.pageSave = undefined;
    mocks.switchRows.clear();
    mocks.selectLists = [];
    mocks.formLabels = [];
    mocks.update.mockReset().mockResolvedValue({ results: [] });
  });

  it.each([
    [false, true, false],
    [true, false, true],
    [true, true, true]
  ])(
    'shows login SMS template input for Pro=%s regardless of 2FA=%s and removes deprecated registration template input',
    async (isPro, login2faEnabled, visible) => {
      mocks.isPro = isPro;
      mocks.login2faEnabled = login2faEnabled;
      mocks.authOverrides = {
        loginProviders: {
          phone: { accessKeyId: 'ak', signName: 'sign' },
          sms: { login: { zh: 'LOGIN_TPL' } }
        }
      };
      mocks.authSecretKeys = new Set(['loginProviders.phone.accessKeySecret']);
      const html = renderToStaticMarkup(React.createElement(AuthSettings));
      expect(html.includes('id="smsLogin"')).toBe(isPro);
      expect(mocks.formLabels.includes('admin:login_code_chinese_template')).toBe(visible);
      expect(mocks.formLabels).not.toContain('admin:registration_code_chinese_template');

      if (isPro) {
        const config = resolveSystemInstanceConfig({ auth: mocks.authOverrides as any });
        await mocks.save!({
          ...config.auth,
          passwordLoginMinuteLimitCount: 10,
          maxLoginSession: 10
        });
        const authItem = mocks.update.mock.calls[0][0].items.find(
          (item: { domain: string }) => item.domain === 'auth'
        );
        expect(authItem.overrides.loginProviders.sms).toEqual({
          login: { zh: 'LOGIN_TPL' },
          resetPassword: { zh: '' },
          changePassword: { zh: '' },
          bindNotification: { zh: '' },
          modelDeprecation: { zh: '' }
        });
        expect(authItem.overrides.loginProviders.sms).not.toHaveProperty('register');
      }
    }
  );

  it('shows prerequisite links instead of email switch or SMS templates when SMTP/Aliyun SMS are unconfigured', () => {
    mocks.isPro = true;
    const unconfiguredHtml = renderToStaticMarkup(React.createElement(AuthSettings));
    expect(unconfiguredHtml).toContain('href="/admin/settings/core#email"');
    expect(unconfiguredHtml).toContain('admin:please_configure_smtp_first');
    expect(unconfiguredHtml).toContain('admin:smtp_service');
    expect(mocks.switchRows.has('admin:enable_email_self_registration')).toBe(false);

    expect(unconfiguredHtml).toContain('href="/admin/settings/core#sms"');
    expect(unconfiguredHtml).toContain('admin:aliyun_sms_not_configured');
    expect(unconfiguredHtml).toContain('admin:aliyun_sms');
    expect(mocks.formLabels).not.toContain('admin:login_code_chinese_template');

    mocks.switchRows.clear();
    mocks.authOverrides = { loginProviders: { email: { register: true } } };
    const legacyEnabledWithoutSmtpHtml = renderToStaticMarkup(React.createElement(AuthSettings));
    expect(legacyEnabledWithoutSmtpHtml).toContain('href="/admin/settings/core#email"');
    expect(mocks.switchRows.has('admin:enable_email_self_registration')).toBe(true);

    mocks.switchRows.clear();
    mocks.formLabels = [];
    mocks.authOverrides = {
      loginProviders: {
        email: { smtp: 'smtp.example.com', user: 'noreply@example.com' },
        phone: { accessKeyId: 'ak', signName: 'sign' }
      }
    };
    mocks.authSecretKeys = new Set([
      'loginProviders.email.pass',
      'loginProviders.phone.accessKeySecret'
    ]);
    const configuredHtml = renderToStaticMarkup(React.createElement(AuthSettings));
    expect(configuredHtml).not.toContain('href="/admin/settings/core#email"');
    expect(configuredHtml).not.toContain('href="/admin/settings/core#sms"');
    expect(mocks.switchRows.has('admin:enable_email_self_registration')).toBe(true);
    expect(mocks.formLabels).toContain('admin:login_code_chinese_template');
  });

  it.each([false, true])(
    'shows cancellation SMS template inputs only when accountCancellation.enabled=%s',
    (enabled) => {
      mocks.isPro = true;
      mocks.authOverrides = { accountCancellation: { enabled } };
      const html = renderToStaticMarkup(React.createElement(AuthSettings));
      expect(html.includes('id="accountSettings"')).toBe(true);
      expect(mocks.formLabels.includes('admin:cancellation_request_chinese_template')).toBe(
        enabled
      );
      expect(mocks.formLabels.includes('admin:cancellation_reminder_chinese_template')).toBe(
        enabled
      );
      expect(mocks.formLabels.includes('admin:same_day_cancellation_chinese_template')).toBe(
        enabled
      );
    }
  );

  it.each([
    [false, true, false],
    [true, false, false],
    [true, true, true]
  ])(
    'shows WeCom service-provider section and directory for Pro=%s / SaaS=%s',
    (isPro, saas, visible) => {
      mocks.isPro = isPro;
      mocks.enableSaasAdminConfig = saas;
      const html = renderToStaticMarkup(React.createElement(AuthSettings));
      expect(html.includes('id="wecomLogin"')).toBe(visible);
      expect(html.includes('admin:wecom_login')).toBe(visible);
      expect(mocks.formLabels.includes('SuiteId')).toBe(visible);
    }
  );

  it('places account cancellation after login protection in both content and directory', () => {
    mocks.isPro = true;
    const html = renderToStaticMarkup(React.createElement(AuthSettings));
    const sections = [...html.matchAll(/<section id="([^"]+)"/g)].map((match) => match[1]);
    expect(sections.slice(0, 3)).toEqual([
      'passwordSecurity',
      'loginProtection',
      'accountSettings'
    ]);
    const tocValue = html.match(/data-toc="([^"]+)"/)?.[1].replaceAll('&quot;', '"');
    expect(tocValue).toBeDefined();
    const parsedToc: unknown = JSON.parse(tocValue!);
    const toc = z.array(z.object({ id: z.string(), label: z.string() })).parse(parsedToc);
    expect(toc.slice(0, 3).map((item) => item.id)).toEqual(sections.slice(0, 3));
    expect(toc[0].label).toBe('admin:password_security');
  });

  it.each([false, true])(
    'hides missing or empty deprecated fast-login entries for Pro=%s',
    (isPro) => {
      mocks.isPro = isPro;
      for (const overrides of [{}, { fastLogin: [] }]) {
        mocks.authOverrides = overrides;
        const html = renderToStaticMarkup(React.createElement(AuthSettings));
        expect(html.includes('id="fastLogin"')).toBe(false);
      }
    }
  );

  it.each([false, true])('keeps existing fast-login entries visible only for Pro=%s', (isPro) => {
    mocks.isPro = isPro;
    mocks.authOverrides = { fastLogin: [{ key: 'legacy', authUrl: 'https://login.test' }] };
    const html = renderToStaticMarkup(React.createElement(AuthSettings));
    expect(html.includes('id="fastLogin"')).toBe(isPro);
  });

  it.each([false, true])(
    'places the editable file domain under core downloads for Pro=%s',
    async (isPro) => {
      mocks.isPro = isPro;
      renderToStaticMarkup(React.createElement(CoreSettings));
      expect(mocks.formLabels).toContain('admin:file_service_domain');
      expect(mocks.formLabels).not.toContain('admin:agent_execution_engine');
      expect(mocks.formLabels).not.toContain('admin:openapi_key_prefix');
      const config = resolveSystemInstanceConfig({});
      await mocks.save!({
        multipleDataToBase64: false,
        downloadMode: 'short-proxy',
        fileDomain: 'https://files.test',
        externalEndpoint: '',
        cdnEndpoint: '',
        publicUrl: 'https://main.test',
        openApiPrefix: 'fastgpt',
        email: config.auth.loginProviders.email,
        documentParse: config.providers.documentParse,
        phone: config.auth.loginProviders.phone
      });
      const storage = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'storage'
      );
      expect(storage.overrides.fileDomain).toBe('https://files.test');
      const siteItem = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'site'
      );
      expect(siteItem.overrides).toEqual({ publicUrl: 'https://main.test' });
      expect(() =>
        parseDomainOverrides({ domain: 'storage', overrides: storage.overrides })
      ).not.toThrow();
      mocks.formLabels = [];
      renderToStaticMarkup(React.createElement(LimitsSettings));
      expect(mocks.formLabels).not.toContain('admin:file_service_domain');
    }
  );

  it.each([false, true])('shows the evaluation row limit only for Pro=%s', (isPro) => {
    mocks.isPro = isPro;
    renderToStaticMarkup(React.createElement(LimitsSettings));
    expect(mocks.formLabels.includes('admin:evaluation_max_rows')).toBe(isPro);
  });

  it('enables upload validation by default and maps the positive switch to persisted skip semantics', async () => {
    renderToStaticMarkup(React.createElement(SecuritySettings));
    const uploadValidation = mocks.switchRows.get('admin:upload_file_type_check')!;
    expect(uploadValidation.isChecked).toBe(true);
    expect(mocks.formLabels).not.toContain('admin:external_resource_domain_whitelist');
    expect(mocks.switchRows.get('admin:check_external_file')?.isChecked).toBe(false);

    await uploadValidation.onChange(false);
    await mocks.pageSave!();
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        skipFileTypeCheck: true,
        allowedOriginsEnabled: false,
        allowedOrigins: [],
        fileUrlWhitelist: []
      })
    );

    await uploadValidation.onChange(true);
    await mocks.pageSave!();
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ skipFileTypeCheck: false, fileUrlWhitelist: [] })
    );
  });

  it.each([
    { loaded: undefined, submitted: 100, changed: false },
    { loaded: 17, submitted: 17, changed: false },
    { loaded: 17, submitted: 100, changed: true }
  ])(
    '仅在配额发生变化时提交该字段，加载 $loaded，保存 $submitted',
    async ({ loaded, submitted, changed }) => {
      mocks.resourceOverrides = loaded === undefined ? {} : { outLinkMaxCount: loaded };
      renderToStaticMarkup(React.createElement(LimitsSettings));
      const config = resolveSystemInstanceConfig({});
      await mocks.save!({
        ...config.resource,
        ...config.performance,
        maxFolderDepth: 7,
        outLinkMaxCount: submitted
      });
      const { overrides } = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'resource'
      );
      expect(overrides.maxFolderDepth).toBe(7);
      if (changed) {
        expect(overrides.outLinkMaxCount).toBe(submitted);
      } else {
        expect(overrides).not.toHaveProperty('outLinkMaxCount');
      }
    }
  );

  it.each([
    {
      name: '社区版隐藏且不提交团队模型配额',
      isPro: false,
      loaded: undefined,
      submitted: { maxModelsPerMember: 123, maxChannelsPerMember: 35 },
      expected: undefined
    },
    {
      name: '商业版默认值未改动时省略整个 teamModel 对象',
      isPro: true,
      loaded: undefined,
      submitted: { maxModelsPerMember: 100, maxChannelsPerMember: 20 },
      expected: undefined
    },
    {
      name: '商业版只修改模型上限时不回写渠道默认值',
      isPro: true,
      loaded: undefined,
      submitted: { maxModelsPerMember: 123, maxChannelsPerMember: 20 },
      expected: { maxModelsPerMember: 123 }
    },
    {
      name: '商业版主动恢复模型上限为默认值时仅提交该叶子',
      isPro: true,
      loaded: { maxModelsPerMember: 123 },
      submitted: { maxModelsPerMember: 100, maxChannelsPerMember: 20 },
      expected: { maxModelsPerMember: 100 }
    },
    {
      name: '商业版仅修改渠道上限时保留未改动的自定义模型上限而不回写',
      isPro: true,
      loaded: { maxModelsPerMember: 123 },
      submitted: { maxModelsPerMember: 123, maxChannelsPerMember: 35 },
      expected: { maxChannelsPerMember: 35 }
    }
  ])('团队模型配额增量提交：$name', async ({ isPro, loaded, submitted, expected }) => {
    mocks.isPro = isPro;
    mocks.resourceOverrides = loaded === undefined ? {} : { teamModel: loaded };
    const html = renderToStaticMarkup(React.createElement(LimitsSettings));
    expect(html.includes('id="teamModel"')).toBe(isPro);

    const config = resolveSystemInstanceConfig(
      loaded === undefined ? {} : { resource: { teamModel: loaded } }
    );
    await mocks.save!({
      ...config.resource,
      ...config.performance,
      teamModel: submitted
    });
    const { overrides } = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'resource'
    );
    if (expected === undefined) {
      expect(overrides).not.toHaveProperty('teamModel');
    } else {
      expect(overrides.teamModel).toEqual(expected);
      expect(() => parseDomainOverrides({ domain: 'resource', overrides })).not.toThrow();
    }
  });

  it.each([false, true])('社区版和商业版都展示并保存归档下载配置：isPro=%s', async (isPro) => {
    mocks.isPro = isPro;
    const html = renderToStaticMarkup(React.createElement(LimitsSettings));
    expect(html).toContain('id="datasetArchive"');
    expect(html).toContain('admin:dataset_archive_download');
    expect(mocks.formLabels).toContain('admin:outlink_max_count');
    expect(html.includes('id="exportSync"')).toBe(isPro);
    expect(html.includes('id="task"')).toBe(isPro);
    expect(mocks.formLabels.includes('admin:dataset_export_cooldown_minutes_2')).toBe(isPro);
    expect(mocks.formLabels.includes('admin:website_sync_cooldown_minutes_2')).toBe(isPro);
    expect(mocks.formLabels.includes('admin:evaluation_task_concurrency_limit')).toBe(isPro);
    const config = resolveSystemInstanceConfig({});
    const datasetArchive = {
      maxFiles: 123,
      maxSourceSizeMiB: 456,
      maxConcurrency: 7,
      prepareTimeoutSeconds: 89
    };
    await mocks.save!({
      ...config.resource,
      ...config.performance,
      outLinkMaxCount: 17,
      openApiKeyMaxCount: config.auth.openApiKeyMaxCount,
      fileUrlExpiredDays: config.storage.fileUrlExpiredDays,
      hnswEfSearch: config.vector.hnswEfSearch,
      vectorRecallConcurrency: 8,
      exportDatasetLimitMinutes: 20,
      websiteSyncLimitMinuted: 60,
      evaluationMaxRows: 0,
      datasetArchive
    });
    const resource = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'resource'
    );
    expect(resource.overrides.outLinkMaxCount).toBe(17);
    expect(resource.overrides.datasetArchive).toEqual(datasetArchive);
    if (isPro) expect(resource.overrides.evaluationMaxRows).toBe(0);
    else expect(resource.overrides).not.toHaveProperty('evaluationMaxRows');
    const items = mocks.update.mock.calls[0][0].items;
    expect(
      items.find((item: { domain: string }) => item.domain === 'vector').overrides
        .vectorRecallConcurrency
    ).toBe(8);
    if (isPro) {
      expect(resource.overrides).toMatchObject({
        exportDatasetLimitMinutes: 20,
        websiteSyncLimitMinuted: 60
      });
      expect(
        items.find((item: { domain: string }) => item.domain === 'performance').overrides.task
      ).toEqual(config.performance.task);
    } else {
      expect(resource.overrides).not.toHaveProperty('exportDatasetLimitMinutes');
      expect(resource.overrides).not.toHaveProperty('websiteSyncLimitMinuted');
      expect(
        items.find((item: { domain: string }) => item.domain === 'performance').overrides
      ).not.toHaveProperty('task');
    }
    // 整页提交必须符合新契约，不能夹带已移除的流恢复、埋点间隔或召回上限。
    for (const item of mocks.update.mock.calls[0][0].items) {
      expect(() =>
        parseDomainOverrides({ domain: item.domain, overrides: item.overrides })
      ).not.toThrow();
    }
  });

  it.each([undefined, false])(
    'hides deprecated OpenAI accounts when saved value is %s',
    (value) => {
      mocks.featureOverrides = value === undefined ? {} : { showOpenaiAccount: value };
      renderToStaticMarkup(React.createElement(FeatureSettings));
      expect(mocks.switchRows.has('admin:show_openai_account')).toBe(false);
    }
  );

  it('lets an existing enabled instance disable OpenAI accounts and hides the saved false value', async () => {
    mocks.isPro = true;
    mocks.featureOverrides = { showOpenaiAccount: true };
    renderToStaticMarkup(React.createElement(FeatureSettings));
    const toggle = mocks.switchRows.get('admin:show_openai_account')!;
    expect(toggle.isChecked).toBe(true);
    toggle.onChange(false);
    await mocks.pageSave!();
    const saved = mocks.patch.mock.calls[0][0];
    expect(saved.showOpenaiAccount).toBe(false);

    mocks.featureOverrides = saved;
    mocks.switchRows.clear();
    renderToStaticMarkup(React.createElement(FeatureSettings));
    expect(mocks.switchRows.has('admin:show_openai_account')).toBe(false);
  });

  it('商业版功能页按三方能力分组并可保存', async () => {
    mocks.isPro = true;
    const html = renderToStaticMarkup(React.createElement(FeatureSettings));
    const datasets = html.match(/<section id="thirdPartyDatasets">(.*?)<\/section>/)?.[1];
    const channels = html.match(/<section id="thirdPartyPublishChannels">(.*?)<\/section>/)?.[1];
    expect(datasets).toBeDefined();
    expect(channels).toBeDefined();
    // 输入外观已 mock，Controller 仍会执行并记录实际绑定的字段标签。
    expect([...mocks.switchRows.keys()]).toEqual(
      expect.arrayContaining([
        'admin:enable_feishu_data_source',
        'admin:enable_yuque_data_source',
        'admin:enable_dingtalk_data_source',
        'admin:publish_channel_personal_wechat'
      ])
    );
    expect(mocks.switchRows.has('admin:show_workflow_builder')).toBe(false);
    expect(mocks.switchRows.has('admin:disable_runtime_cache')).toBe(false);
    // 门户版权配置仅 SaaS 展示，私有化商业版不展示且保存不写入该字段。
    expect(mocks.switchRows.has('admin:hide_chat_copyright_setting')).toBe(false);
    mocks.switchRows.get('admin:enable_feishu_data_source')!.onChange(false);
    mocks.switchRows.get('admin:publish_channel_personal_wechat')!.onChange(false);
    await mocks.pageSave!();
    const overrides = mocks.patch.mock.calls[0][0];
    expect(() => parseDomainOverrides({ domain: 'feature', overrides })).not.toThrow();
    expect(overrides).not.toHaveProperty('hideChatCopyrightSetting');
    expect(overrides).toMatchObject({
      showDatasetFeishu: false,
      showPublishWechat: false
    });
  });

  it('仅 SaaS 商业版在功能页展示并可保存门户版权配置开关', async () => {
    mocks.isPro = true;
    mocks.enableSaasAdminConfig = true;
    renderToStaticMarkup(React.createElement(FeatureSettings));
    const copyright = mocks.switchRows.get('admin:hide_chat_copyright_setting')!;
    expect(copyright.isChecked).toBe(true);
    copyright.onChange(false);
    await mocks.pageSave!();
    const overrides = mocks.patch.mock.calls[0][0];
    expect(() => parseDomainOverrides({ domain: 'feature', overrides })).not.toThrow();
    expect(overrides).toMatchObject({
      hideChatCopyrightSetting: true
    });
  });

  it('hides community SMTP/SMS sections and excludes their default form values from the save', async () => {
    const html = renderToStaticMarkup(React.createElement(CoreSettings));
    expect(html).not.toContain('id="email"');
    expect(html).not.toContain('id="sms"');
    const config = resolveSystemInstanceConfig({});
    await mocks.save!({
      teamMode: 'multi',
      multipleDataToBase64: false,
      downloadMode: 'short-proxy',
      externalEndpoint: '',
      cdnEndpoint: '',
      publicUrl: 'https://main.test',
      openApiPrefix: 'community',
      email: config.auth.loginProviders.email,
      documentParse: config.providers.documentParse,
      phone: config.auth.loginProviders.phone
    });
    const auth = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'auth'
    );
    expect(auth.overrides).toEqual({});
    expect(html).not.toContain('id="team"');
  });

  it('keeps Pro SMTP/SMS editable and preserves another hidden provider override', async () => {
    mocks.isPro = true;
    mocks.authOverrides = {
      loginProviders: {
        wecom: { providerSecret: 'keep-hidden-secret' },
        sms: {
          modelDeprecation: { zh: 'MODEL_DEP_TPL' }
        }
      }
    };
    const html = renderToStaticMarkup(React.createElement(CoreSettings));
    expect(html).toContain('id="email"');
    expect(html).toContain('id="sms"');
    expect(mocks.formLabels).toContain('admin:login_code_chinese_template');
    expect(mocks.formLabels).toContain('admin:reset_password_chinese_template');
    expect(mocks.formLabels).toContain('admin:change_password_chinese_template');
    expect(mocks.formLabels).toContain('admin:binding_notification_chinese_template');
    expect(mocks.formLabels).toContain('admin:model_deprecation_chinese_template');

    const config = resolveSystemInstanceConfig({});
    await mocks.save!({
      email: { ...config.auth.loginProviders.email, smtp: 'smtp.example.com' },
      documentParse: config.providers.documentParse,
      phone: config.auth.loginProviders.phone,
      sms: {
        login: { zh: 'CORE_LOGIN_TPL' },
        resetPassword: { zh: 'CORE_RESET_TPL' },
        changePassword: { zh: 'CORE_CHANGE_TPL' },
        bindNotification: { zh: 'CORE_BIND_TPL' },
        modelDeprecation: { zh: 'CORE_MODEL_DEP_TPL' }
      }
    });
    const auth = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'auth'
    );
    expect(auth.overrides.loginProviders).toMatchObject({
      email: { smtp: 'smtp.example.com' },
      wecom: { providerSecret: 'keep-hidden-secret' },
      sms: {
        login: { zh: 'CORE_LOGIN_TPL' },
        resetPassword: { zh: 'CORE_RESET_TPL' },
        changePassword: { zh: 'CORE_CHANGE_TPL' },
        bindNotification: { zh: 'CORE_BIND_TPL' },
        modelDeprecation: { zh: 'CORE_MODEL_DEP_TPL' }
      }
    });
    expect(auth.overrides.loginProviders.sms).not.toHaveProperty('register');
  });

  it.each([false, true])(
    'shows and saves email registration switch on core page when SMTP is configured: register=%s',
    async (register) => {
      mocks.isPro = true;
      mocks.authOverrides = { loginProviders: { email: { register: !register } } };
      renderToStaticMarkup(React.createElement(CoreSettings));
      expect(mocks.switchRows.has('admin:enable_email_self_registration')).toBe(true);

      const config = resolveSystemInstanceConfig({});
      await mocks.save!({
        documentParse: config.providers.documentParse,
        email: {
          ...config.auth.loginProviders.email,
          smtp: 'smtp.example.com',
          register
        },
        phone: config.auth.loginProviders.phone
      });
      const auth = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'auth'
      );
      expect(auth.overrides.loginProviders.email).toMatchObject({
        smtp: 'smtp.example.com',
        register
      });

      // 清空 SMTP 时强制关闭邮箱注册开关，避免留下无法发码的注册入口。
      mocks.update.mockClear();
      await mocks.save!({
        documentParse: config.providers.documentParse,
        email: {
          ...config.auth.loginProviders.email,
          smtp: '',
          register: true
        },
        phone: config.auth.loginProviders.phone
      });
      const clearedAuth = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'auth'
      );
      expect(clearedAuth.overrides.loginProviders.email.register).toBe(false);
    }
  );

  it('hides community email registration and filters it from the auth page payload', async () => {
    const html = renderToStaticMarkup(React.createElement(AuthSettings));
    expect(html).not.toContain('id="emailLogin"');
    expect(html).not.toContain('id="passwordSecurity"');
    expect(html).not.toContain('id="loginProtection"');
    const config = resolveSystemInstanceConfig({});
    await mocks.save!({
      ...config.auth,
      passwordLoginMinuteLimitCount: 10,
      maxLoginSession: 10
    });
    const auth = mocks.update.mock.calls[0][0].items[0];
    expect(auth.overrides).not.toHaveProperty('loginProviders.email');
    expect(auth.overrides).not.toHaveProperty('passwordExpiredMonth');
    const security = mocks.update.mock.calls[0][0].items[1];
    expect(security.overrides).not.toHaveProperty('passwordLoginMinuteLimitCount');
    expect(security.overrides).not.toHaveProperty('maxLoginSession');
  });

  it('removes team mode from the core page and excludes historical overrides on save', async () => {
    mocks.isPro = true;
    mocks.authOverrides = {
      teamMode: 'sync',
      loginProviders: { wecom: { providerSecret: 'keep-secret' } }
    };
    const html = renderToStaticMarkup(React.createElement(CoreSettings));
    expect(html).not.toContain('name="teamMode"');
    expect(html).not.toContain('id="team"');
    const config = resolveSystemInstanceConfig({});
    await mocks.save!({
      multipleDataToBase64: false,
      downloadMode: 'short-proxy',
      externalEndpoint: '',
      cdnEndpoint: '',
      publicUrl: 'https://main.test',
      openApiPrefix: 'fastgpt',
      email: config.auth.loginProviders.email,
      documentParse: config.providers.documentParse,
      phone: config.auth.loginProviders.phone
    });
    const submitted = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'auth'
    );
    expect(submitted.overrides).not.toHaveProperty('teamMode');
    expect(submitted.overrides.loginProviders.wecom.providerSecret).toBe('keep-secret');
    const featureSubmitted = mocks.update.mock.calls[0][0].items.find(
      (item: { domain: string }) => item.domain === 'feature'
    );
    expect(featureSubmitted.overrides).not.toHaveProperty('agentEngine');
  });

  it.each([false, true])(
    'controls Sangfor parser visibility via ENABLE_SANGFOR_ADMIN_CONFIG=%s and translates TextIn option',
    async (enableSangfor) => {
      mocks.enableSangforAdminConfig = enableSangfor;
      mocks.providersOverrides = {
        documentParse: {
          provider: 'sangfor',
          sangfor: {
            url: 'https://sangfor.internal.test',
            extensions: 'pdf,docx',
            timeoutSeconds: 45
          }
        }
      };
      renderToStaticMarkup(React.createElement(CoreSettings));
      const providerOptions = mocks.selectLists.find((list) =>
        list.some((item) => item.value === 'somark')
      )!;
      expect(providerOptions).toContainEqual({
        label: 'admin:document_parse_provider_textin',
        value: 'textln'
      });
      expect(providerOptions.some((item) => item.value === 'sangfor')).toBe(enableSangfor);
      expect(mocks.formLabels.includes('admin:sangfor_parsing_api_endpoint')).toBe(enableSangfor);

      // 关闭深信服展示开关时保存核心页，数据库中已有深信服配置原样保留，历史废弃的 sangfor.timeoutSeconds 自动剥离并通过严格校验。
      if (!enableSangfor) {
        const config = resolveSystemInstanceConfig(
          {
            providers: mocks.providersOverrides as any
          },
          { strict: false }
        );
        await mocks.save!({
          agentEngine: 'fastAgent',
          multipleDataToBase64: false,
          downloadMode: 'short-proxy',
          externalEndpoint: '',
          cdnEndpoint: '',
          publicUrl: 'https://main.test',
          email: config.auth.loginProviders.email,
          documentParse: {
            ...config.providers.documentParse,
            provider: 'somark'
          },
          phone: config.auth.loginProviders.phone
        });
        const providersItem = mocks.update.mock.calls[0][0].items.find(
          (item: { domain: string }) => item.domain === 'providers'
        );
        expect(providersItem.overrides.documentParse.sangfor).toEqual({
          url: 'https://sangfor.internal.test',
          extensions: 'pdf,docx'
        });
        expect(() =>
          parseDomainOverrides({ domain: 'providers', overrides: providersItem.overrides })
        ).not.toThrow();
      }
    }
  );

  it.each([
    ['single' as const, true],
    ['multi' as const, true],
    ['sync' as const, false]
  ])(
    'shows and submits allowMemberEditName under accountSettings for teamMode=%s -> visible=%s',
    async (teamMode, visible) => {
      mocks.isPro = true;
      mocks.teamMode = teamMode;
      const html = renderToStaticMarkup(React.createElement(AuthSettings));

      expect(html.includes('id="accountSettings"')).toBe(true);
      expect(mocks.switchRows.has('admin:allow_member_edit_name')).toBe(visible);

      const config = resolveSystemInstanceConfig({ auth: { allowMemberEditName: false } });
      await mocks.save!({
        ...config.auth,
        passwordLoginMinuteLimitCount: 10,
        maxLoginSession: 10
      });
      const authItem = mocks.update.mock.calls[0][0].items.find(
        (item: { domain: string }) => item.domain === 'auth'
      );
      if (visible) {
        expect(authItem.overrides.allowMemberEditName).toBe(false);
      } else {
        expect(authItem.overrides).not.toHaveProperty('allowMemberEditName');
      }
    }
  );
});
