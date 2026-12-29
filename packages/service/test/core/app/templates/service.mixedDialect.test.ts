import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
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

  it('runs both non-S3 and managed-S3 mutations on OceanBase now that S3TtlRepoToken supports OceanBase', async () => {
    const mockOb = createMockOceanBaseKysely((query) => {
      const normalized = query.sql.trim().toLowerCase();
      if (normalized.startsWith('select')) {
        if (normalized.includes('count(*)')) {
          return { rows: [{ template_count: '0', tag_count: '0' }] };
        }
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

    // 2. PR OB-2 (#9139) 合入后 S3TtlRepoToken 已支持 OceanBase，携带托管 S3 头像的 create/update 均在同一 OceanBase 事务内完成
    const txCountBeforeManaged = oceanBaseTxSpy.mock.calls.length;
    await service.create(createBaseTemplateInput(MANAGED_AVATAR));
    await service.update({ templateId: 'commercial-s3', avatar: MANAGED_AVATAR });
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(txCountBeforeManaged + 2);

    // 3. update（旧头像为托管 S3 key）与 delete（旧头像为托管 S3 key）同样走 OceanBase 事务完成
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

    await managedService.update({ templateId: 'commercial-s3-old', avatar: '' });
    await managedService.delete('commercial-s3-old');
    expect(managedTxSpy).toHaveBeenCalledTimes(2);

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
