import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { AppTemplateData } from '@fastgpt/service/core/app/templates/service';

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    listWorkflows: vi.fn(async () => [])
  }
}));

vi.mock('@fastgpt/dal/redis/caches', () => ({
  systemVersionCache: {
    getOrInitialize: vi.fn(async () => 'v1'),
    refresh: vi.fn(async () => 1)
  }
}));

const MANAGED_AVATAR = '/api/system/img/avatar/team-1/logo.png';

const createBaseTemplateInput = (avatar: string) => ({
  name: 'Mixed Mode Template',
  intro: 'intro',
  avatar,
  tags: ['agent'],
  type: AppTypeEnum.workflow,
  isActive: true,
  workflow: { nodes: [], edges: [] }
});

describe('AppTemplateData hybrid-mode & default Mongo transaction routing', () => {
  beforeEach(async () => {
    await closeDbRuntime();
  });

  afterEach(async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('runs non-S3 mutations on OceanBase in hybrid mode and fails closed before callback for managed S3 avatars', async () => {
    const mockOb = createMockOceanBaseKysely((query) => {
      const normalized = query.sql.trim().toLowerCase();
      if (normalized.startsWith('select')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const oceanBaseTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      transactionRunner: oceanBaseTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt'
      }
    });

    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');

    const service = new AppTemplateData();

    // 1. 无托管 S3 头像的 create / community update / community delete / deleteType 均走 OceanBase 事务
    await service.create(createBaseTemplateInput('/imgs/static.png'));
    await service.update({ templateId: 'community-demo', isActive: false });
    await service.delete('community-demo');
    await service.deleteType('category-demo');
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(4);

    // 2. 携带托管 S3 头像的 create 必须在回调执行前 fail-closed 拒绝混用 OceanBase 与 Mongo-only S3TtlRepository
    const txCountBeforeReject = oceanBaseTxSpy.mock.calls.length;
    await expect(service.create(createBaseTemplateInput(MANAGED_AVATAR))).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbConfigurationError && /Cannot mix .*S3TtlRepository/.test(error.message)
    );
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(txCountBeforeReject);

    // 3. update（新头像为托管 S3 key）同样在回调执行前 fail-closed 拒绝
    await expect(
      service.update({ templateId: 'commercial-s3', avatar: MANAGED_AVATAR })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbConfigurationError && /Cannot mix .*S3TtlRepository/.test(error.message)
    );
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(txCountBeforeReject);

    // 4. update（旧头像为托管 S3 key）与 delete（旧头像为托管 S3 key）同样 fail-closed 拒绝
    const managedMockOb = createMockOceanBaseKysely((query) => {
      const normalized = query.sql.trim().toLowerCase();
      if (normalized.startsWith('select')) {
        return {
          rows: [
            {
              _id: '000000000000000000000001',
              template_id: 'commercial-s3-old',
              name: 'Old Managed',
              avatar: MANAGED_AVATAR
            }
          ]
        };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    const managedTxSpy = vi.fn(async ({ execute }) => execute(managedMockOb.db));
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => managedMockOb.db,
      transactionRunner: managedTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt'
      }
    });
    const managedService = new AppTemplateData();

    await expect(
      managedService.update({ templateId: 'commercial-s3-old', avatar: '' })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbConfigurationError && /Cannot mix .*S3TtlRepository/.test(error.message)
    );
    await expect(managedService.delete('commercial-s3-old')).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbConfigurationError && /Cannot mix .*S3TtlRepository/.test(error.message)
    );
    expect(managedTxSpy).not.toHaveBeenCalled();

    // 确认单仓储 token 工厂仍绑定 OceanBase
    expect(AppTemplateRepoToken.resolveFactory('oceanbase')).toBeTypeOf('function');
  });

  it('keeps default Mongo mode working for create, update, and delete', async () => {
    configureDalRuntime({ dialect: 'mongo' });
    const service = new AppTemplateData();
    await service.create(createBaseTemplateInput('/imgs/mongo-static.png'));
    const all = await service.get();
    const created = all.find((item) => item.name === 'Mixed Mode Template');
    expect(created).toBeDefined();
    if (!created) return;

    await service.update({ templateId: created.templateId, intro: 'updated intro' });
    const deleted = await service.delete(created.templateId);
    expect(deleted).toEqual({ name: 'Mixed Mode Template' });
  });
});
