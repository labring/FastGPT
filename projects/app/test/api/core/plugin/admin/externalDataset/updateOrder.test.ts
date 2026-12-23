import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  saveExternalDatasetPluginOrder: vi.fn(),
  resolvePersistentAdminAuditTmbId: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/core/dataset/externalDataset/service', () => ({
  saveExternalDatasetPluginOrder: mocks.saveExternalDatasetPluginOrder
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  resolvePersistentAdminAuditTmbId: mocks.resolvePersistentAdminAuditTmbId,
  addAuditLog: mocks.addAuditLog
}));

import { handler } from '@/pages/api/core/plugin/admin/externalDataset/updateOrder';

describe('POST /api/core/plugin/admin/externalDataset/updateOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({
      teamId: '507f1f77bcf86cd799439001',
      tmbId: '507f1f77bcf86cd799439002',
      userId: '507f1f77bcf86cd799439003'
    });
    mocks.resolvePersistentAdminAuditTmbId.mockResolvedValue('507f1f77bcf86cd799439099');
    mocks.saveExternalDatasetPluginOrder.mockImplementation(
      async ({ pluginIds }: { pluginIds: string[] }) => [...new Set(pluginIds)]
    );
    mocks.addAuditLog.mockResolvedValue(undefined);
  });

  it('writes system admin audit log with saved ordered pluginIds after order update succeeds', async () => {
    const { req } = createNextHttpContext({
      body: {
        pluginIds: ['custom-http-dataset', 'dify-dataset', 'ragflow-dataset']
      }
    });

    await handler(req);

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

    await expect(handler(req)).rejects.toThrow('DB write failed');
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('does not fail the response when post-commit audit logging throws', async () => {
    mocks.addAuditLog.mockRejectedValueOnce(new Error('audit store unavailable'));
    const { req } = createNextHttpContext({
      body: {
        pluginIds: ['dify-dataset']
      }
    });

    await expect(handler(req)).resolves.toBeUndefined();
    expect(mocks.saveExternalDatasetPluginOrder).toHaveBeenCalledTimes(1);
  });
});
