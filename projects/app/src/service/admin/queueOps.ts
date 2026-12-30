/**
 * 后台任务（BullMQ 队列）运维视图应用侧编排层：
 * 按白名单关联引用批量回表 Team / Dataset / Collection / App / Skill / User / OutLink / Evaluation 展示名称；
 * 单类或单条回表异常均 fail-open 降级，避免局部故障拖垮整页任务或事件列表。
 */
import pLimit from 'p-limit';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { OpsQueueRefType } from '@fastgpt/global/common/opsQueue/constants';
import type {
  OpsQueueJobTargetRef,
  OpsQueueRefTypeOptionalRead
} from '@fastgpt/global/common/opsQueue/type';
import {
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import type {
  AdminOpsQueueEventItem,
  AdminOpsQueueJobItem,
  AdminOpsQueueSchedulerItem
} from '@fastgpt/global/openapi/admin/ops/queue';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { sanitizeQueueErrorText } from '@fastgpt/service/common/opsQueue/redactor';
import type {
  RawAdminOpsQueueEventItem,
  RawAdminOpsQueueJobItem,
  RawAdminOpsQueueSchedulerItem
} from '@fastgpt/service/common/opsQueue/service';
import { getSkillNameAndDeletedMap } from '@fastgpt/service/core/ai/skill/manage/query';
import { getAppNameAndDeletedMap } from '@fastgpt/service/core/app/controller';
import { getUsernameMap } from '@fastgpt/service/support/user/controller';
import { getTeamNameMap } from '@fastgpt/service/support/user/team/utils';

const logger = getLogger(LogCategories.INFRA.QUEUE);

const SINGLE_LOOKUP_CONCURRENCY = 10;

type RefDisplay = {
  name: string | null;
  deleted: boolean;
};

type QueryableRefType =
  | 'team'
  | 'dataset'
  | 'collection'
  | 'app'
  | 'skill'
  | 'user'
  | 'outlink'
  | 'evaluation';

type LookupBucket = {
  entries: Map<string, RefDisplay>;
  failed: boolean;
  failedIds: Set<string>;
};

type CollectedRefIds = Record<QueryableRefType, string[]>;
type RefLookupMaps = Record<QueryableRefType, LookupBucket>;

const createEmptyBucket = (): LookupBucket => ({
  entries: new Map(),
  failed: false,
  failedIds: new Set()
});

const createEmptyCollectedIds = (): CollectedRefIds => ({
  team: [],
  dataset: [],
  collection: [],
  app: [],
  skill: [],
  user: [],
  outlink: [],
  evaluation: []
});

const isQueryableRefType = (
  type: OpsQueueRefType | OpsQueueRefTypeOptionalRead
): type is QueryableRefType =>
  type === 'team' ||
  type === 'dataset' ||
  type === 'collection' ||
  type === 'app' ||
  type === 'skill' ||
  type === 'user' ||
  type === 'outlink' ||
  type === 'evaluation';

const collectRefId = (
  collected: CollectedRefIds,
  type: OpsQueueRefType | OpsQueueRefTypeOptionalRead,
  rawId: string | undefined
) => {
  if (!rawId || !isQueryableRefType(type)) return;
  collected[type].push(rawId);
};

const toUniqueTrimmedStrings = (values: ReadonlyArray<string>): string[] => {
  const unique = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique);
};

const runBatchLookup = async (
  refType: Exclude<QueryableRefType, 'outlink' | 'evaluation'>,
  rawIds: ReadonlyArray<string>,
  loader: (uniqueIds: string[]) => Promise<Map<string, RefDisplay>>
): Promise<LookupBucket> => {
  const uniqueIds = toUniqueEntityIds(rawIds);
  if (uniqueIds.length === 0) return createEmptyBucket();

  try {
    const entries = await loader(uniqueIds);
    return { entries, failed: false, failedIds: new Set() };
  } catch (error) {
    logger.warn('Failed to enrich queue ops resource names, degrading gracefully', {
      refType,
      count: uniqueIds.length,
      error: sanitizeQueueErrorText(error, 300)
    });
    return { entries: new Map(), failed: true, failedIds: new Set() };
  }
};

const runBoundedSingleLookup = async (
  refType: 'outlink' | 'evaluation',
  uniqueIds: ReadonlyArray<string>,
  loader: (id: string) => Promise<string | null>
): Promise<LookupBucket> => {
  if (uniqueIds.length === 0) return createEmptyBucket();

  const bucket = createEmptyBucket();
  const limit = pLimit(SINGLE_LOOKUP_CONCURRENCY);

  await Promise.all(
    uniqueIds.map((id) =>
      limit(async () => {
        try {
          const name = await loader(id);
          if (name !== null) {
            bucket.entries.set(id, { name: name || null, deleted: false });
          }
        } catch (error) {
          bucket.failedIds.add(id);
          logger.warn('Failed to enrich queue ops single resource name, degrading gracefully', {
            refType,
            id,
            error: sanitizeQueueErrorText(error, 300)
          });
        }
      })
    )
  );

  return bucket;
};

async function loadRefLookupMaps(collected: CollectedRefIds): Promise<RefLookupMaps> {
  const outlinkIds = toUniqueTrimmedStrings(collected.outlink);
  const evaluationIds = toUniqueEntityIds(collected.evaluation);

  const [team, dataset, collection, app, skill, user, outlink, evaluation] = await Promise.all([
    runBatchLookup('team', collected.team, async (ids) => {
      const nameMap = await getTeamNameMap(ids);
      const entries = new Map<string, RefDisplay>();
      for (const [id, name] of nameMap) {
        entries.set(normalizeEntityId(id), { name: name || null, deleted: false });
      }
      return entries;
    }),
    runBatchLookup('dataset', collected.dataset, async (ids) => {
      const rows = await injectRepo(DatasetRepoToken).listNamesByIds({
        ids,
        useReadReplica: true
      });
      const entries = new Map<string, RefDisplay>();
      for (const row of rows) {
        entries.set(normalizeEntityId(row._id), { name: row.name || null, deleted: false });
      }
      return entries;
    }),
    runBatchLookup('collection', collected.collection, async (ids) => {
      const rows = await injectRepo(DatasetCollectionRepoToken).findByIds({
        ids,
        useReadReplica: true
      });
      const entries = new Map<string, RefDisplay>();
      for (const row of rows) {
        entries.set(normalizeEntityId(row._id), { name: row.name || null, deleted: false });
      }
      return entries;
    }),
    runBatchLookup('app', collected.app, async (ids) => {
      const appMap = await getAppNameAndDeletedMap(ids);
      const entries = new Map<string, RefDisplay>();
      for (const [id, entry] of appMap) {
        entries.set(normalizeEntityId(id), { name: entry.name || null, deleted: entry.deleted });
      }
      return entries;
    }),
    runBatchLookup('skill', collected.skill, async (ids) => {
      const skillMap = await getSkillNameAndDeletedMap(ids);
      const entries = new Map<string, RefDisplay>();
      for (const [id, entry] of skillMap) {
        entries.set(normalizeEntityId(id), { name: entry.name || null, deleted: entry.deleted });
      }
      return entries;
    }),
    runBatchLookup('user', collected.user, async (ids) => {
      const nameMap = await getUsernameMap(ids);
      const entries = new Map<string, RefDisplay>();
      for (const [id, name] of nameMap) {
        entries.set(normalizeEntityId(id), { name: name || null, deleted: false });
      }
      return entries;
    }),
    // 当前仅 wechatPoll/wechatReply 产生 outlink 引用；OutLinkRepo 的 findPublicShareMetaByShareId
    // 固定按 type=share 查询且投影不含 name，因此使用 findByShareIdAndType(..., wechat) 仅提取 name。
    runBoundedSingleLookup('outlink', outlinkIds, async (shareId) => {
      const outlinkDoc = await injectRepo(OutLinkRepoToken).findByShareIdAndType({
        shareId,
        type: PublishChannelEnum.wechat,
        useReadReplica: true
      });
      return outlinkDoc ? outlinkDoc.name : null;
    }),
    runBoundedSingleLookup('evaluation', evaluationIds, async (id) => {
      const evaluationDoc = await injectRepo(EvaluationRepoToken).findById({
        id,
        useReadReplica: true
      });
      return evaluationDoc ? evaluationDoc.name : null;
    })
  ]);

  return { team, dataset, collection, app, skill, user, outlink, evaluation };
}

const resolveRefDisplay = (
  type: OpsQueueRefType | OpsQueueRefTypeOptionalRead,
  rawId: string,
  maps: RefLookupMaps
): RefDisplay => {
  if (!isQueryableRefType(type)) {
    return { name: null, deleted: false };
  }

  const bucket = maps[type];
  if (type === 'outlink') {
    const key = rawId.trim();
    if (key.length === 0 || bucket.failed || bucket.failedIds.has(key)) {
      return { name: null, deleted: false };
    }
    return bucket.entries.get(key) ?? { name: null, deleted: true };
  }

  // 非法/非 24-hex 实体 ID 不可查表，保持 deleted=false 避免误标已删除。
  if (!isValidEntityId(rawId)) {
    return { name: null, deleted: false };
  }
  const key = normalizeEntityId(rawId);
  if (bucket.failed || bucket.failedIds.has(key)) {
    return { name: null, deleted: false };
  }
  return bucket.entries.get(key) ?? { name: null, deleted: true };
};

const enrichRefs = (
  refs: ReadonlyArray<{ type: OpsQueueRefType; id: string }>,
  maps: RefLookupMaps
): OpsQueueJobTargetRef[] =>
  refs.map((ref) => {
    const display = resolveRefDisplay(ref.type, ref.id, maps);
    return {
      type: ref.type,
      id: ref.id,
      name: display.name,
      deleted: display.deleted
    };
  });

const collectIdsFromRefs = (
  items: ReadonlyArray<{ refs: ReadonlyArray<{ type: OpsQueueRefType; id: string }> }>
): CollectedRefIds => {
  const collected = createEmptyCollectedIds();
  for (const item of items) {
    for (const ref of item.refs) {
      collectRefId(collected, ref.type, ref.id);
    }
  }
  return collected;
};

/** 批量回表补充队列任务列表中的白名单资源名称与删除状态。 */
export async function enrichAdminOpsQueueJobs(
  items: RawAdminOpsQueueJobItem[]
): Promise<AdminOpsQueueJobItem[]> {
  if (items.length === 0) return [];
  const maps = await loadRefLookupMaps(collectIdsFromRefs(items));
  return items.map((item) => ({
    ...item,
    refs: enrichRefs(item.refs, maps)
  }));
}

/** 批量回表补充队列定时规则列表中的白名单资源名称与删除状态。 */
export async function enrichAdminOpsQueueSchedulers(
  items: RawAdminOpsQueueSchedulerItem[]
): Promise<AdminOpsQueueSchedulerItem[]> {
  if (items.length === 0) return [];
  const maps = await loadRefLookupMaps(collectIdsFromRefs(items));
  return items.map((item) => ({
    ...item,
    refs: enrichRefs(item.refs, maps)
  }));
}

/** 批量回表补充队列异常事件中的关联资源、团队与用户名称。 */
export async function enrichAdminOpsQueueEvents(
  items: RawAdminOpsQueueEventItem[]
): Promise<AdminOpsQueueEventItem[]> {
  if (items.length === 0) return [];

  const collected = createEmptyCollectedIds();
  for (const item of items) {
    if (item.sourceId && item.sourceType) {
      collectRefId(collected, item.sourceType, item.sourceId);
    }
    collectRefId(collected, 'team', item.teamId);
    collectRefId(collected, 'user', item.userId);
  }

  const maps = await loadRefLookupMaps(collected);

  return items.map((item) => {
    const sourceDisplay =
      item.sourceId && item.sourceType
        ? resolveRefDisplay(item.sourceType, item.sourceId, maps)
        : { name: null, deleted: false };
    const teamName = item.teamId ? resolveRefDisplay('team', item.teamId, maps).name : null;
    const userName = item.userId ? resolveRefDisplay('user', item.userId, maps).name : null;

    return {
      ...item,
      sourceName: sourceDisplay.name,
      sourceDeleted: sourceDisplay.deleted,
      teamName,
      userName
    };
  });
}
