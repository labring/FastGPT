import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { createOceanBaseRuntimeDeps } from '@fastgpt/dal/db/oceanbase/runtime';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import type { AppTemplateRepository } from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, DbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createOceanBaseTestHarness } from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { AppTemplateData } from '@fastgpt/service/core/app/templates/service';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

const requireTemplateObHarness = async () => {
  const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
  if (!obUri) {
    if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
      throw new Error(
        'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1'
      );
    }
    return null;
  }

  const requiredTables = ['app_templates', 'app_template_tags', 'app_template_types'] as const;
  const requiredTableSet = new Set<string>(requiredTables);
  const requiredDdls = coreOceanBaseDdls.filter((ddl) =>
    extractOceanBaseCreateTableNames(ddl).some((name) => requiredTableSet.has(name))
  );
  const harness = await createOceanBaseTestHarness({
    uri: obUri,
    tables: [...requiredTables],
    ddls: requiredDdls
  });
  return { obUri, harness };
};

const seedTemplates = async ({
  tag,
  count,
  extraTags = []
}: {
  tag: string;
  count: number;
  extraTags?: string[];
}) => {
  const repo = injectRepo(AppTemplateRepoToken);
  const batchSize = 50;
  for (let start = 0; start < count; start += batchSize) {
    await Promise.all(
      Array.from({ length: Math.min(batchSize, count - start) }, (_, index) =>
        repo.create({
          templateId: `commercial-limit-${tag}-${start + index}`,
          name: `Template ${start + index}`,
          tags: [tag, ...extraTags],
          type: AppTypeEnum.simple,
          workflow: { nodes: [], edges: [] }
        })
      )
    );
  }
};

describe('AppTemplateData.deleteType synchronous transaction cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects over-limit deleteType with zero writes and no cache refresh', async () => {
    const data = new AppTemplateData();
    const refreshSpy = vi.spyOn(data, 'refreshVersion').mockResolvedValue(undefined);
    const templateRepo = injectRepo(AppTemplateRepoToken);
    const typeRepo = injectRepo(AppTemplateTypeRepoToken);
    const typeId = 'over-limit-tag';
    const overLimitCount = Math.floor(MAX_SYNC_DELETE_AFFECTED_ROWS / 2) + 1;

    await typeRepo.upsert({ typeId, typeName: 'Over Limit' });
    await seedTemplates({ tag: typeId, count: overLimitCount });

    const impacted = await templateRepo.countByTag({ tag: typeId });
    expect(impacted).toEqual({
      templateCount: overLimitCount,
      tagCount: overLimitCount
    });
    expect(impacted.templateCount + impacted.tagCount).toBeGreaterThan(
      MAX_SYNC_DELETE_AFFECTED_ROWS
    );

    await expect(data.deleteType(typeId)).rejects.toThrow(SyncDeleteLimitExceededError);

    expect(await typeRepo.findByTypeId({ typeId })).not.toBeNull();
    expect(await templateRepo.countByTag({ tag: typeId })).toEqual(impacted);
    expect(
      await templateRepo.findByTemplateId({
        templateId: `commercial-limit-${typeId}-0`
      })
    ).not.toBeNull();
    expect(refreshSpy).not.toHaveBeenCalled();

    // 清理超限夹具，避免影响同文件后续用例
    await templateRepo.deleteByTag({ tag: typeId });
    await typeRepo.deleteByTypeId({ typeId });
  });

  it('rolls back within-bound deleteType atomically with outer tx and refreshes once after commit', async () => {
    const data = new AppTemplateData();
    const refreshSpy = vi.spyOn(data, 'refreshVersion').mockResolvedValue(undefined);
    const templateRepo = injectRepo(AppTemplateRepoToken);
    const typeRepo = injectRepo(AppTemplateTypeRepoToken);
    const typeId = 'within-limit-tag';

    await typeRepo.upsert({ typeId, typeName: 'Within Limit' });
    await templateRepo.create({
      templateId: 'commercial-within-1',
      name: 'Within 1',
      tags: [typeId, 'extra'],
      type: AppTypeEnum.simple,
      workflow: { nodes: [], edges: [] }
    });
    await templateRepo.create({
      templateId: 'commercial-within-2',
      name: 'Within 2',
      tags: [typeId],
      type: AppTypeEnum.simple,
      workflow: { nodes: [], edges: [] }
    });

    const impacted = await templateRepo.countByTag({ tag: typeId });
    expect(impacted).toEqual({ templateCount: 2, tagCount: 3 });
    expect(impacted.templateCount + impacted.tagCount).toBeLessThanOrEqual(
      MAX_SYNC_DELETE_AFFECTED_ROWS
    );

    await expect(
      runInTransaction(async (tx) => {
        await data.deleteType(typeId, tx);
        throw new Error('force deleteType rollback');
      })
    ).rejects.toThrow('force deleteType rollback');

    expect(await typeRepo.findByTypeId({ typeId })).not.toBeNull();
    expect(
      await templateRepo.findByTemplateId({ templateId: 'commercial-within-1' })
    ).not.toBeNull();
    expect(await templateRepo.countByTag({ tag: typeId })).toEqual(impacted);
    expect(refreshSpy).not.toHaveBeenCalled();

    await runInTransaction(async (tx) => {
      await data.deleteType(typeId, tx);
    });

    expect(await typeRepo.findByTypeId({ typeId })).toBeNull();
    expect(await templateRepo.findByTemplateId({ templateId: 'commercial-within-1' })).toBeNull();
    expect(await templateRepo.countByTag({ tag: typeId })).toEqual({
      templateCount: 0,
      tagCount: 0
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('rolls back within-bound deleteType and refreshes once after commit on SeekDB', async () => {
    const obSetup = await requireTemplateObHarness();
    if (!obSetup) return;
    const { harness: obHarness } = obSetup;

    try {
      const data = new AppTemplateData();
      const refreshSpy = vi.spyOn(data, 'refreshVersion').mockResolvedValue(undefined);
      const templateRepo = injectRepo(AppTemplateRepoToken);
      const typeRepo = injectRepo(AppTemplateTypeRepoToken);
      const typeId = 'within-limit-ob-tag';

      await typeRepo.upsert({ typeId, typeName: 'Within Limit OB' });
      await templateRepo.create({
        templateId: 'commercial-within-ob-1',
        name: 'Within OB 1',
        tags: [typeId, 'extra'],
        type: AppTypeEnum.simple,
        workflow: { nodes: [], edges: [] }
      });
      await templateRepo.create({
        templateId: 'commercial-within-ob-2',
        name: 'Within OB 2',
        tags: [typeId],
        type: AppTypeEnum.simple,
        workflow: { nodes: [], edges: [] }
      });

      await expect(
        runInTransaction(async (tx) => {
          await data.deleteType(typeId, tx);
          throw new Error('force ob deleteType rollback');
        })
      ).rejects.toThrow('force ob deleteType rollback');

      expect(await typeRepo.findByTypeId({ typeId })).not.toBeNull();
      expect(
        await templateRepo.findByTemplateId({ templateId: 'commercial-within-ob-1' })
      ).not.toBeNull();
      expect(await templateRepo.countByTag({ tag: typeId })).toEqual({
        templateCount: 2,
        tagCount: 3
      });
      expect(refreshSpy).not.toHaveBeenCalled();

      await runInTransaction(async (tx) => {
        await data.deleteType(typeId, tx);
      });

      expect(await typeRepo.findByTypeId({ typeId })).toBeNull();
      expect(
        await templateRepo.findByTemplateId({ templateId: 'commercial-within-ob-1' })
      ).toBeNull();
      expect(await templateRepo.countByTag({ tag: typeId })).toEqual({
        templateCount: 0,
        tagCount: 0
      });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    } finally {
      await closeDbRuntime();
      await obHarness.close().catch(() => undefined);
      configureDalRuntime({ dialect: 'mongo' });
    }
  });

  it('rejects concurrent extra tag committed between precheck and deleteByTag on SeekDB with full rollback and zero cache refresh', async () => {
    const obSetup = await requireTemplateObHarness();
    if (!obSetup) return;
    const { obUri, harness: obHarness } = obSetup;

    let markCountReached!: () => void;
    const countReached = new Promise<void>((resolve) => {
      markCountReached = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let secondRuntime: DbRuntime | undefined;

    try {
      const dbRow = await obHarness.db
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const parsedUrl = new URL(obUri);
      parsedUrl.pathname = `/${dbRow.db}`;
      const obUrl = parsedUrl.toString();
      secondRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: obUrl,
        ...createOceanBaseRuntimeDeps({ mainWriteUrl: obUrl })
      });
      const secondRepo = AppTemplateRepoToken.resolveFactory('oceanbase')(secondRuntime);

      const typeRepo = injectRepo(AppTemplateTypeRepoToken);
      const realTemplateRepo = injectRepo(AppTemplateRepoToken);
      const typeId = 'concurrent-delete-limit-tag';
      await typeRepo.upsert({ typeId, typeName: 'Concurrent Limit' });

      const parents = Array.from({ length: 500 }, (_, index) => ({
        _id: createEntityId(),
        template_id: `commercial-concurrent-${index}`,
        name: `Concurrent ${index}`,
        has_tags: 1,
        promote_tags: '[]',
        hide_tags: '[]',
        sort_order: index
      }));
      const tags = parents.map((parent) => ({
        template_row_id: parent._id,
        tag_order: 0,
        tag: typeId
      }));
      await obHarness.db.insertInto('app_templates').values(parents.slice(0, 250)).execute();
      await obHarness.db.insertInto('app_templates').values(parents.slice(250)).execute();
      await obHarness.db.insertInto('app_template_tags').values(tags.slice(0, 250)).execute();
      await obHarness.db.insertInto('app_template_tags').values(tags.slice(250)).execute();

      const wrappedRepo: AppTemplateRepository = new Proxy(realTemplateRepo, {
        get(target, prop, receiver) {
          if (prop === 'countByTag') {
            return async (input: Parameters<AppTemplateRepository['countByTag']>[0]) => {
              const impact = await target.countByTag(input);
              markCountReached();
              await deleteGate;
              return impact;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      const data = new AppTemplateData({ appTemplateRepo: wrappedRepo });
      const refreshSpy = vi.spyOn(data, 'refreshVersion').mockResolvedValue(undefined);

      const deletePromise = data.deleteType(typeId);
      await countReached;

      // 预检计数返回后（1000 行），第二连接通过 upsertByTemplateId 保留目标标签并给其中一个模板追加 1 个标签。
      const updatedTemplateId = parents[0]!.template_id;
      await runInTransaction(
        async (secondTx) => {
          await secondRepo.upsertByTemplateId({
            templateId: updatedTemplateId,
            tags: [typeId, 'concurrent-extra-tag'],
            tx: secondTx
          });
        },
        { repos: [AppTemplateRepoToken], runtime: secondRuntime }
      );
      expect(await realTemplateRepo.countByTag({ tag: typeId })).toEqual({
        templateCount: 500,
        tagCount: 501
      });

      releaseDelete();
      const error = await deletePromise.catch((err) => err);
      expect(error).toBeInstanceOf(SyncDeleteLimitExceededError);
      expect(error).toMatchObject({
        operation: 'appTemplate.deleteType',
        actualRows: 1001,
        maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
      });
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(await typeRepo.findByTypeId({ typeId })).not.toBeNull();
      expect(await realTemplateRepo.countByTag({ tag: typeId })).toEqual({
        templateCount: 500,
        tagCount: 501
      });
      expect(
        (await realTemplateRepo.findByTemplateId({ templateId: updatedTemplateId }))?.tags
      ).toEqual([typeId, 'concurrent-extra-tag']);
    } finally {
      releaseDelete();
      await closeDbRuntime();
      await secondRuntime?.close().catch(() => undefined);
      await obHarness.close().catch(() => undefined);
      configureDalRuntime({ dialect: 'mongo' });
    }
  }, 60_000);
});
