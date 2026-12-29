import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  listExternalDatasetPlugins: vi.fn(),
  countExternalDatasetsByPluginIds: vi.fn(),
  getExternalDatasetPluginOrder: vi.fn(),
  sortExternalDatasetPlugins: vi.fn(),
  saveExternalDatasetPluginOrder: vi.fn(),
  disableSystemPlugin: vi.fn(),
  restoreSystemPlugin: vi.fn(),
  resolvePersistentAdminAuditTmbId: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  listExternalDatasetPlugins: mocks.listExternalDatasetPlugins
}));

vi.mock('@fastgpt/service/core/dataset/externalDataset/service', () => ({
  countExternalDatasetsByPluginIds: mocks.countExternalDatasetsByPluginIds
}));

vi.mock('@fastgpt/service/core/dataset/externalDataset/plugins', () => ({
  getExternalDatasetPluginOrder: mocks.getExternalDatasetPluginOrder,
  sortExternalDatasetPlugins: mocks.sortExternalDatasetPlugins,
  saveExternalDatasetPluginOrder: mocks.saveExternalDatasetPluginOrder
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle', () => ({
  disableSystemPlugin: mocks.disableSystemPlugin,
  restoreSystemPlugin: mocks.restoreSystemPlugin
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  resolvePersistentAdminAuditTmbId: mocks.resolvePersistentAdminAuditTmbId,
  addAuditLog: mocks.addAuditLog
}));

import { handler as disableHandler } from '@/pages/api/core/plugin/admin/externalDataset/disable';
import { handler as listHandler } from '@/pages/api/core/plugin/admin/externalDataset/list';
import { handler as restoreHandler } from '@/pages/api/core/plugin/admin/externalDataset/restore';
import { handler as updateOrderHandler } from '@/pages/api/core/plugin/admin/externalDataset/updateOrder';

describe('admin externalDataset disable / restore audit anchoring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({
      teamId: '507f1f77bcf86cd799439001',
      tmbId: '507f1f77bcf86cd799439002',
      userId: '507f1f77bcf86cd799439003'
    });
    mocks.listExternalDatasetPlugins.mockResolvedValue([
      {
        pluginId: 'dify-dataset',
        name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' }
      }
    ]);
    mocks.countExternalDatasetsByPluginIds.mockResolvedValue(new Map([['dify-dataset', 3]]));
    mocks.getExternalDatasetPluginOrder.mockResolvedValue(['dify-dataset', 'ragflow-dataset']);
    mocks.sortExternalDatasetPlugins.mockImplementation((plugins: unknown[]) => plugins);
    mocks.saveExternalDatasetPluginOrder.mockImplementation(
      async ({ pluginIds }: { pluginIds: string[] }) => [...new Set(pluginIds)]
    );
    mocks.disableSystemPlugin.mockResolvedValue(undefined);
    mocks.restoreSystemPlugin.mockResolvedValue(undefined);
    mocks.resolvePersistentAdminAuditTmbId.mockResolvedValue('507f1f77bcf86cd799439099');
    mocks.addAuditLog.mockResolvedValue(undefined);
  });

  it('writes disable audit to SYSTEM_ADMIN_AUDIT_TEAM_ID with persistent tmbId and awaits completion', async () => {
    const { req } = createNextHttpContext({
      body: { pluginId: 'dify-dataset' }
    });

    const res = await disableHandler(req);

    expect(res).toEqual({
      pluginId: 'dify-dataset',
      referencedDatasetCount: 3
    });
    expect(mocks.countExternalDatasetsByPluginIds).toHaveBeenCalledExactlyOnceWith([
      'dify-dataset'
    ]);
    expect(mocks.disableSystemPlugin).toHaveBeenCalledWith('dify-dataset');
    expect(mocks.resolvePersistentAdminAuditTmbId).toHaveBeenCalledWith({
      userId: '507f1f77bcf86cd799439003',
      fallbackTmbId: '507f1f77bcf86cd799439002'
    });
    expect(mocks.addAuditLog).toHaveBeenCalledWith({
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '507f1f77bcf86cd799439099',
      event: AdminAuditEventEnum.ADMIN_DELETE_PLUGIN,
      params: { pluginName: 'Dify KB' }
    });
  });

  it('writes restore audit to SYSTEM_ADMIN_AUDIT_TEAM_ID and does not fail response if audit throws', async () => {
    mocks.addAuditLog.mockRejectedValueOnce(new Error('audit unavailable'));
    const { req } = createNextHttpContext({
      body: { pluginId: 'dify-dataset' }
    });

    const res = await restoreHandler(req);

    expect(res).toEqual({ pluginId: 'dify-dataset' });
    expect(mocks.restoreSystemPlugin).toHaveBeenCalledWith('dify-dataset');
    expect(mocks.addAuditLog).toHaveBeenCalledWith({
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '507f1f77bcf86cd799439099',
      event: AdminAuditEventEnum.ADMIN_UPDATE_PLUGIN,
      params: { pluginName: 'Dify KB' }
    });
  });

  it('returns version and etag for installed external dataset plugins in list API', async () => {
    mocks.countExternalDatasetsByPluginIds.mockResolvedValue(new Map([['dify-dataset', 2]]));
    mocks.listExternalDatasetPlugins.mockResolvedValue([
      {
        pluginId: 'dify-dataset',
        version: '1.0.0',
        etag: 'sha256:dify-etag-v1',
        name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' },
        description: { en: 'Dify adapter', 'zh-CN': 'Dify 适配器' },
        icon: 'https://example.com/dify.svg',
        installationStatus: 'active'
      },
      {
        pluginId: 'ragflow-dataset',
        version: '1.0.0',
        name: { en: 'RAGFlow KB', 'zh-CN': 'RAGFlow 知识库' },
        installationStatus: 'disabled'
      }
    ]);

    const { req } = createNextHttpContext({
      method: 'GET',
      headers: { 'accept-language': 'zh-CN' }
    });

    const result = await listHandler(req);
    expect(mocks.countExternalDatasetsByPluginIds).toHaveBeenCalledExactlyOnceWith([
      'dify-dataset',
      'ragflow-dataset'
    ]);

    expect(result).toEqual([
      {
        pluginId: 'dify-dataset',
        version: '1.0.0',
        etag: 'sha256:dify-etag-v1',
        name: { en: 'Dify KB', 'zh-CN': 'Dify 知识库' },
        description: { en: 'Dify adapter', 'zh-CN': 'Dify 适配器' },
        avatar: 'https://example.com/dify.svg',
        installationStatus: 'active',
        referencedDatasetCount: 2
      },
      {
        pluginId: 'ragflow-dataset',
        version: '1.0.0',
        etag: undefined,
        name: { en: 'RAGFlow KB', 'zh-CN': 'RAGFlow 知识库' },
        description: undefined,
        avatar: undefined,
        installationStatus: 'disabled',
        referencedDatasetCount: 0
      }
    ]);
  });

  it('writes system admin audit log with saved ordered pluginIds after order update succeeds', async () => {
    const { req } = createNextHttpContext({
      body: {
        pluginIds: ['custom-http-dataset', 'dify-dataset', 'ragflow-dataset']
      }
    });

    await updateOrderHandler(req);

    expect(mocks.saveExternalDatasetPluginOrder).toHaveBeenCalledWith({
      pluginIds: ['custom-http-dataset', 'dify-dataset', 'ragflow-dataset']
    });
    expect(mocks.resolvePersistentAdminAuditTmbId).toHaveBeenCalledWith({
      userId: '507f1f77bcf86cd799439003',
      fallbackTmbId: '507f1f77bcf86cd799439002'
    });
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenCalledWith({
      teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
      tmbId: '507f1f77bcf86cd799439099',
      event: AdminAuditEventEnum.ADMIN_UPDATE_EXTERNAL_DATASET_ORDER,
      params: {
        pluginIds: ['custom-http-dataset', 'dify-dataset', 'ragflow-dataset']
      }
    });
  });

  it('does not write audit log when saving external dataset plugin order fails', async () => {
    mocks.saveExternalDatasetPluginOrder.mockRejectedValueOnce(new Error('DB write failed'));
    const { req } = createNextHttpContext({
      body: {
        pluginIds: ['dify-dataset', 'custom-http-dataset']
      }
    });

    await expect(updateOrderHandler(req)).rejects.toThrow('DB write failed');
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('does not fail the response when post-commit order audit logging throws', async () => {
    mocks.addAuditLog.mockRejectedValueOnce(new Error('audit store unavailable'));
    const { req } = createNextHttpContext({
      body: {
        pluginIds: ['dify-dataset']
      }
    });

    await expect(updateOrderHandler(req)).resolves.toBeUndefined();
    expect(mocks.saveExternalDatasetPluginOrder).toHaveBeenCalledTimes(1);
  });
});
