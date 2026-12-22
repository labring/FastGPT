import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppTemplateData } from '@fastgpt/service/core/app/templates/service';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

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
});
