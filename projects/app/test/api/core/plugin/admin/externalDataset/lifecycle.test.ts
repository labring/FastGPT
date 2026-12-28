import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  listExternalDatasetPlugins: vi.fn(),
  countExternalDatasetsByPluginId: vi.fn(),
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
  countExternalDatasetsByPluginId: mocks.countExternalDatasetsByPluginId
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
import { handler as restoreHandler } from '@/pages/api/core/plugin/admin/externalDataset/restore';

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
    mocks.countExternalDatasetsByPluginId.mockResolvedValue(3);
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
});
