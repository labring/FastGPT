import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionMongo } from '../../../../common/mongo';
import { runWithHttpRequestContext } from '../../../../common/http/requestContext';
import { systemInstanceConfig } from '../../../../common/system/systemInstanceConfig/service';
import {
  getSystemConfigRuntimeState,
  getSystemInstanceConfig
} from '../../../../common/system/systemInstanceConfig/runtime';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import {
  countSystemInstanceConfigDocs,
  findOneSystemInstanceConfigDoc,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const license = {
  schemaVersion: 2 as const,
  licenseType: 'official' as const,
  company: 'synthetic',
  startTime: '2020-01-01T00:00:00.000Z',
  expiredTime: '2030-01-01T00:00:00.000Z',
  limits: { maxUsers: 0, maxApps: 0, maxDatasets: 0 },
  functions: {
    sso: true,
    pay: true,
    eval: true,
    datasetEnhance: true,
    assistantGenerate: true,
    portal: true,
    sandboxSkills: true
  }
};

beforeEach(() => {
  global.systemInstanceConfig = resolveSystemInstanceConfig();
  getSystemConfigRuntimeState().rejectedLicense = undefined;
  getSystemConfigRuntimeState().frontendContext = { commercialService: true };
});
afterEach(() => vi.restoreAllMocks());

describe('SystemInstanceConfigManager', () => {
  it('keeps stored Pro data inactive in community mode and restores it when a Pro process loads the same scopes', async () => {
    await seedSystemInstanceConfigDocs([
      { domain: 'proEnv', revision: 1, overrides: { teamMode: 'multi' } },
      {
        domain: 'commercial',
        revision: 1,
        overrides: { subPlans: { extraDatasetSize: { price: 7 } } }
      },
      { domain: 'license', revision: 1, overrides: { data: license } },
      {
        domain: 'feature',
        revision: 1,
        overrides: {
          multipleDataToBase64: true,
          hideChatCopyrightSetting: false,
          enableTeamPluginUpload: true,
          enableTeamModel: true,
          showComplianceCopywriting: true,
          showDatasetFeishu: false,
          showDatasetYuque: false,
          showDatasetDingtalk: false,
          showPublishWecom: true,
          showPublishWechat: false
        }
      }
    ]);
    // 模拟升级前存量库中残留已下架的 agentEngine='piAgent'（绕过新 schema 写入校验写入原始脏字段）
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'feature' },
      { $set: { 'overrides.agentEngine': 'piAgent' } }
    );
    systemInstanceConfig.setFrontendContext({ commercialService: false });
    const community = await systemInstanceConfig.refresh();
    expect(community.proEnv.teamMode).toBe('single');
    expect(community.commercial.subPlans).toBeUndefined();
    expect(community.license.data).toBeUndefined();
    expect(getSystemInstanceConfig().feature).not.toHaveProperty('agentEngine');
    expect(getSystemInstanceConfig().feature).toMatchObject({
      multipleDataToBase64: true,
      hideChatCopyrightSetting: true,
      enableTeamPluginUpload: false,
      enableTeamModel: false,
      showComplianceCopywriting: false,
      showDatasetFeishu: true,
      showDatasetYuque: true,
      showDatasetDingtalk: true,
      showPublishFeishu: false,
      showPublishDingtalk: false,
      showPublishWecom: false,
      showPublishOffiaccount: false,
      showPublishWechat: true
    });
    expect(global.feConfigs.hideChatCopyrightSetting).toBe(true);
    expect(global.feConfigs.enable_team_plugin_upload).toBe(false);
    expect(global.feConfigs.show_publish_wechat).toBe(true);
    systemInstanceConfig.setFrontendContext({ commercialService: true });
    const pro = await systemInstanceConfig.refresh();
    expect(pro.feature).not.toHaveProperty('agentEngine');
    expect(pro.proEnv.teamMode).toBe('multi');
    expect(pro.commercial.subPlans?.extraDatasetSize?.price).toBe(7);
    expect(pro.license.data).toEqual(license);
    expect(pro.feature.hideChatCopyrightSetting).toBe(false);
    expect(pro.feature.enableTeamPluginUpload).toBe(true);
    expect(pro.feature.enableTeamModel).toBe(true);
    expect(pro.feature.showDatasetFeishu).toBe(false);
    expect(pro.feature.showPublishWechat).toBe(false);

    // 管理端读取与局部更新均安全剥离残留的 agentEngine，不阻断管理员保存有效字段
    const adminRead = await systemInstanceConfig.readForEdit('feature', 'pro');
    expect(adminRead.effectiveConfig).not.toHaveProperty('agentEngine');
    expect(adminRead.overrides).not.toHaveProperty('agentEngine');
    await systemInstanceConfig.update({
      items: [
        {
          domain: 'feature',
          expectedRevision: adminRead.revision,
          overrides: { multipleDataToBase64: false }
        }
      ],
      actor: { actor: 'admin' }
    });
    const cleanedDoc = await findOneSystemInstanceConfigDoc({ domain: 'feature' });
    expect(cleanedDoc?.overrides).not.toHaveProperty('agentEngine');
  });
  it('joins an outer write transaction without publishing uncommitted state', async () => {
    const previous = systemInstanceConfig.get();
    await expect(
      runInTransaction(async (tx) => {
        const session = bridgeDbSessionToClientSession(tx, 'main');
        await systemInstanceConfig.update(
          {
            items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'uncommitted' } }],
            actor: { actor: 'admin' }
          },
          tx
        );
        expect(systemInstanceConfig.get()).toBe(previous);
        expect(
          await getSystemInstanceConfigCollection().countDocuments({ domain: 'site' }, { session })
        ).toBe(1);
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(await countSystemInstanceConfigDocs({ domain: 'site' })).toBe(0);
    expect(systemInstanceConfig.get()).toBe(previous);
  });
  it('merges consecutive updates from the same outer transaction before publishing', async () => {
    const previous = systemInstanceConfig.get();
    await runInTransaction(async (tx) => {
      await systemInstanceConfig.update(
        {
          items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'first' } }],
          actor: { actor: 'admin' }
        },
        tx
      );
      await systemInstanceConfig.update(
        {
          items: [
            { domain: 'site', expectedRevision: 1, overrides: { description: 'second' } },
            { domain: 'security', expectedRevision: 0, overrides: { checkExternalFile: true } }
          ],
          actor: { actor: 'admin' }
        },
        tx
      );
      expect(systemInstanceConfig.get()).toBe(previous);
    });
    const doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
    expect(doc).toMatchObject({ revision: 2, overrides: { name: 'first', description: 'second' } });
    expect(systemInstanceConfig.get()).toBe(previous);
    const current = await systemInstanceConfig.refresh();
    expect(current.site).toMatchObject({ name: 'first', description: 'second' });
    expect(current.security.checkExternalFile).toBe(true);
  });
  it('loads all scopes with defaults without consulting migration state or importing old snapshots', async () => {
    const legacyCollection = connectionMongo.connection.collection('systemconfigs');
    await legacyCollection.insertOne({
      type: 'fastgpt',
      value: { feConfigs: { systemTitle: 'old' } },
      createTime: new Date()
    });
    await seedSystemInstanceConfigDocs([
      { domain: 'site', revision: 1, overrides: { name: 'new' } },
      {
        domain: 'commercial',
        revision: 1,
        overrides: { subPlans: { extraDatasetSize: { price: 4 } } }
      },
      {
        domain: 'operations',
        revision: 1,
        overrides: { systemMsgModal: { id: '1', content: 'hello' } }
      },
      { domain: 'proEnv', revision: 1, overrides: { teamMode: 'multi' } }
    ]);
    const config = await systemInstanceConfig.initialize();
    expect(Object.keys(config)).toHaveLength(18);
    expect(config).toBe(global.systemInstanceConfig);
    expect(systemInstanceConfig.get()).toBe(getSystemInstanceConfig());
    expect(config.site.name).toBe('new');
    expect(config.commercial.subPlans?.extraDatasetSize?.price).toBe(4);
    expect(config.operations.systemMsgModal?.content).toBe('hello');
    expect(config.proEnv.teamMode).toBe('multi');
    expect(config.instanceId.instanceId).toBeUndefined();
    expect(config.license.data).toBeUndefined();
    expect(config.performance.dataset.documentMaxProcess).toBe(10);
    expect(global.feConfigs.systemTitle).toBe('new');
    expect(await countSystemInstanceConfigDocs()).toBe(4);
  });

  it('publishes invalid stored fields without throwing and accepts the administrator repair', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { name: 'valid' }
    });
    await systemInstanceConfig.refresh();
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'site' },
      { $set: { 'overrides.name': 7 }, $inc: { revision: 1 } }
    );
    expect((await systemInstanceConfig.refresh()).site.name).toBe(7);
    expect(global.feConfigs.systemTitle).toBe(7);
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'site' },
      { $set: { 'overrides.name': 'recovered' }, $inc: { revision: 1 } }
    );
    expect((await systemInstanceConfig.refresh()).site.name).toBe('recovered');
  });

  it('drops invalid legacy license cache while preserving its source and other scopes', async () => {
    await seedSystemInstanceConfigDocs([
      { domain: 'site', revision: 1, overrides: { name: 'available' } },
      {
        domain: 'license',
        revision: 1,
        overrides: { license: 'needs-reverification', data: { functions: { pay: 'true' } } }
      }
    ]);
    const snapshot = await systemInstanceConfig.initialize();
    expect(snapshot.site.name).toBe('available');
    expect(snapshot.license.license).toBe('needs-reverification');
    expect(snapshot.license.data).toBeUndefined();
    expect(systemInstanceConfig.isLicenseActive()).toBe(false);
  });

  it('serializes refresh reads so a slow earlier load cannot overwrite a newer publication', async () => {
    const controller = await import('../../../../common/system/systemInstanceConfig/controller');
    let release!: () => void;
    let started!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const load = vi
      .spyOn(controller, 'getSystemInstanceConfigSnapshot')
      .mockImplementationOnce(async () => {
        started();
        await barrier;
        return {
          snapshot: resolveSystemInstanceConfig({ site: { name: 'first' } }),
          versionTag: '1'
        };
      })
      .mockResolvedValueOnce({
        snapshot: resolveSystemInstanceConfig({ site: { name: 'second' } }),
        versionTag: '2'
      });
    const first = systemInstanceConfig.refresh();
    await entered;
    const second = systemInstanceConfig.refresh();
    expect(load).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(systemInstanceConfig.get().site.name).toBe('second');
    expect(global.feConfigs.systemTitle).toBe('second');
  });

  it('exposes only the frontend projection and recomputes license expiry without database changes', async () => {
    systemInstanceConfig.setFrontendContext({ commercialService: true });
    global.systemInstanceConfig = resolveSystemInstanceConfig({
      site: { customDomain: { kc: { aliyun: 'synthetic-kube-secret' } } },
      auth: { loginProviders: { email: { pass: 'synthetic-mail-secret' } } },
      commercial: { payment: { alipay: { appPrivateKey: 'synthetic-pay-secret' } } },
      license: { license: 'synthetic-raw-license', data: license }
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2029-01-01T00:00:00Z'));
      const before = systemInstanceConfig.getClientConfig();
      expect(before.feConfigs.isPlus).toBe(true);
      expect(systemInstanceConfig.isLicenseActive()).toBe(true);
      const text = JSON.stringify(before);
      for (const value of [
        'synthetic-kube-secret',
        'synthetic-mail-secret',
        'synthetic-pay-secret',
        'synthetic-raw-license'
      ]) {
        expect(text).not.toContain(value);
      }
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      const after = systemInstanceConfig.getClientConfig();
      expect(after.feConfigs.isPlus).toBe(false);
      expect(systemInstanceConfig.isLicenseActive()).toBe(false);
      expect(systemInstanceConfig.getLicenseStatus()).toBe('expired');
      expect(after.version).not.toBe(before.version);
      expect(systemInstanceConfig.get().license.data).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes request-scoped agentSandboxPreviewEnabled and version without mutating shared context', () => {
    const cfg = resolveSystemInstanceConfig({ site: { publicUrl: 'https://app.example.com' } });
    Object.assign(cfg.subservice.agentSandbox, {
      enabled: true,
      proxy: {
        wsUrl: 'wss://sandbox.example.com/sub',
        previewUrl: 'https://sandbox.example.com/sub',
        secret: 'proxy_secret_32_characters_minimum'
      }
    });
    global.systemInstanceConfig = cfg;
    const baseContext = { ...getSystemConfigRuntimeState().frontendContext };

    const cross = systemInstanceConfig.getClientConfig({
      requestOrigins: ['https://app.example.com']
    });
    const same = runWithHttpRequestContext(
      { requestOrigins: ['https://sandbox.example.com'] },
      () => systemInstanceConfig.getClientConfig()
    );
    expect(cross.feConfigs.agentSandboxPreviewEnabled).toBe(true);
    expect(same.feConfigs.agentSandboxPreviewEnabled).toBe(false);
    expect(same.version).not.toBe(cross.version);
    expect(systemInstanceConfig.getClientConfig().feConfigs.agentSandboxPreviewEnabled).toBe(true);
    expect(getSystemConfigRuntimeState().frontendContext).toEqual(baseContext);
  });

  it('rejects a failed license source across refreshes without rejecting a newer activation', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'license',
      revision: 1,
      overrides: { license: 'old', data: license }
    });
    await systemInstanceConfig.refresh();
    systemInstanceConfig.invalidateLicense('old');
    expect(systemInstanceConfig.get().license.data).toBeUndefined();
    expect((await systemInstanceConfig.refresh()).license.data).toBeUndefined();
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'license' },
      { $set: { 'overrides.license': 'new' }, $inc: { revision: 1 } }
    );
    expect((await systemInstanceConfig.refresh()).license.data).toEqual(license);
    systemInstanceConfig.invalidateLicense('incoming');
    expect(systemInstanceConfig.get().license.data).toEqual(license);
    await getSystemInstanceConfigCollection().updateOne(
      { domain: 'license' },
      { $set: { 'overrides.license': 'incoming' }, $inc: { revision: 1 } }
    );
    expect((await systemInstanceConfig.refresh()).license.data).toBeUndefined();
    systemInstanceConfig.acceptLicense('incoming');
    expect((await systemInstanceConfig.refresh()).license.data).toEqual(license);
  });
});
