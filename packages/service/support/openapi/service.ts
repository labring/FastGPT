import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { ApiKeyAuditParams } from '@fastgpt/global/support/openapi/schema';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { type ClientSession, Types } from '../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../common/mongo/sessionRun';
import { MongoApp } from '../../core/app/schema';
import { MongoTeamMember } from '../user/team/teamMemberSchema';
import { MongoOpenApi } from './schema';
import { getOpenApiTypeFilter, getOpenApiAppIdFilter } from './utils';
import { addAuditLog } from '../user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  type AuditResourceType,
  buildAppAuditResource,
  buildEntityAuditResource
} from '@fastgpt/global/support/user/audit/type';
import { getLogger, LogCategories } from '../../common/logger';

const logger = getLogger(LogCategories.INFRA.MONGO);

/**
 * 将指定成员的应用 Key 交给绑定应用的当前 owner，必须在应用交接之后、同一事务中调用。
 * 区分显式接收人与已有应用归属：允许同团队 active 或可恢复的 forbidden 应用负责人承接该 Key，
 * 同时继续校验应用未删除且负责人未离职/跨团队。返回脱敏审计数据，由事务拥有者提交后记录。
 */
export const transferAppApiKeys = async ({
  teamId,
  fromTmbIds,
  appIds,
  session,
  tx
}: {
  teamId: string;
  fromTmbIds: string[];
  appIds?: string[];
  session?: ClientSession;
  tx?: DbSession;
}): Promise<ApiKeyAuditParams[]> => {
  if (!fromTmbIds.length || appIds?.length === 0) return [];
  const activeSession = session ?? bridgeDbSessionToClientSession(tx);
  const normalizedFromTmbIds = fromTmbIds.map((id) => normalizeEntityId(String(id)));
  const keys = await MongoOpenApi.find(
    {
      teamId,
      ...getOpenApiTypeFilter(ApiKeyTypeEnum.app),
      tmbId: { $in: normalizedFromTmbIds },
      ...(appIds ? getOpenApiAppIdFilter(appIds) : {})
    },
    '_id name appId tmbId',
    activeSession ? { session: activeSession } : undefined
  ).lean();
  if (keys.length === 0) return [];

  const apps = await MongoApp.find(
    { teamId, _id: { $in: keys.map((key) => key.appId) }, deleteTime: null },
    '_id tmbId',
    activeSession ? { session: activeSession } : undefined
  ).lean();
  const appMap = new Map(
    apps.map((app) => [normalizeEntityId(String(app._id)), normalizeEntityId(String(app.tmbId))])
  );
  // 同步模式手动停用（forbidden）与待确认离开（pendingLeave）均保留应用归属等待恢复或交接，
  // 因此允许同团队 active/forbidden/pendingLeave 应用负责人承接已有应用绑定 Key，同时继续拒绝已离职（leave）负责人。
  const owners = await MongoTeamMember.find(
    {
      teamId,
      _id: { $in: [...appMap.values()] },
      status: {
        $in: [
          TeamMemberStatusEnum.active,
          TeamMemberStatusEnum.forbidden,
          TeamMemberStatusEnum.pendingLeave
        ]
      }
    },
    '_id',
    activeSession ? { session: activeSession } : undefined
  ).lean();
  const ownerIds = new Set(owners.map((owner) => normalizeEntityId(String(owner._id))));
  const changes: ApiKeyAuditParams[] = [];
  for (const key of keys) {
    const appId = normalizeEntityId(String(key.appId));
    const nextOwner = appMap.get(appId);
    if (!nextOwner || !ownerIds.has(nextOwner)) throw new Error('Application Key owner is invalid');
    if (nextOwner === normalizeEntityId(String(key.tmbId))) continue;
    const result = await MongoOpenApi.updateOne(
      { _id: key._id, teamId, tmbId: key.tmbId, ...getOpenApiAppIdFilter([appId]) },
      { $set: { tmbId: nextOwner } },
      activeSession ? { session: activeSession } : undefined
    );
    if (result.matchedCount !== 1) throw new Error('Application Key ownership changed');
    changes.push({
      keyId: normalizeEntityId(String(key._id)),
      keyName: key.name,
      keyType: ApiKeyTypeEnum.app,
      appId,
      fromTmbId: normalizeEntityId(String(key.tmbId)),
      toTmbId: nextOwner
    });
  }
  return changes;
};

/** 事务成功后记录归属变化；自动离职流程使用 system 作用域，不伪造离职者操作。 */
export const auditAppApiKeyTransfers = async ({
  teamId,
  changes,
  actorTmbId
}: {
  teamId: string;
  changes: ApiKeyAuditParams[];
  actorTmbId?: string;
}) => {
  const appIds = [...new Set(changes.map((item) => item.appId).filter(Boolean))];
  const apps = await (async () => {
    if (appIds.length === 0) return [];
    try {
      return await MongoApp.find({ teamId, _id: { $in: appIds } }, '_id name avatar type').lean();
    } catch (error) {
      logger.warn('Failed to enrich app metadata for API key transfer audit', {
        error,
        teamId,
        appCount: appIds.length
      });
      return [];
    }
  })();
  const appMap = new Map(apps.map((app) => [String(app._id).toLowerCase(), app]));

  for (const params of changes) {
    const boundApp = params.appId ? appMap.get(String(params.appId).toLowerCase()) : undefined;
    const resources = [
      buildEntityAuditResource({
        type: AuditResourceTypeEnum.apiKey,
        id: params.keyId,
        name: params.keyName
      }),
      ...(params.appId
        ? [
            boundApp
              ? buildAppAuditResource(boundApp)
              : buildEntityAuditResource({ type: AuditResourceTypeEnum.app, id: params.appId })
          ]
        : [])
    ].filter((item): item is AuditResourceType => Boolean(item));
    await addAuditLog({
      teamId,
      ...(actorTmbId ? { tmbId: actorTmbId } : { scope: 'system' as const }),
      event: AuditEventEnum.UPDATE_API_KEY,
      resources,
      params
    });
  }
};

/** 统计指定成员个人 API Key 中每个标签的绑定数量。 */
export const countPersonalOpenApiKeysByTagIds = async ({
  teamId,
  tmbId,
  tagIds,
  tx
}: {
  teamId: string;
  tmbId: string;
  tagIds: string[];
  tx?: DbSession;
}): Promise<Map<string, number>> => {
  const session = bridgeDbSessionToClientSession(tx);
  if (tagIds.length === 0 || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
    return new Map();
  }

  const validTagIds = Array.from(new Set(tagIds.filter(isValidEntityId)));
  if (validTagIds.length === 0) {
    return new Map();
  }

  const tagObjectIds = validTagIds.map((id) => new Types.ObjectId(id));
  const aggregate = MongoOpenApi.aggregate<{
    _id: (typeof tagObjectIds)[number];
    keyCount: number;
  }>([
    {
      $match: {
        ...getOpenApiTypeFilter(ApiKeyTypeEnum.personal),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        tagIds: { $in: tagObjectIds }
      }
    },
    { $unwind: '$tagIds' },
    {
      $match: {
        tagIds: { $in: tagObjectIds }
      }
    },
    {
      $group: {
        _id: '$tagIds',
        keyCount: { $sum: 1 }
      }
    }
  ]);
  if (session !== undefined) {
    aggregate.session(session);
  }

  const keyCountAgg = await aggregate;
  return new Map(keyCountAgg.map((item) => [String(item._id ?? ''), item.keyCount]));
};

/** 从指定成员的个人 API Key 中解绑已删除标签。 */
export const unbindTagFromPersonalOpenApis = async ({
  teamId,
  tmbId,
  tagId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tagId: string;
  tx?: DbSession;
}): Promise<void> => {
  const session = bridgeDbSessionToClientSession(tx);
  if (!isValidEntityId(tagId) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
    return;
  }

  await MongoOpenApi.updateMany(
    {
      ...getOpenApiTypeFilter(ApiKeyTypeEnum.personal),
      teamId,
      tmbId
    },
    {
      $pull: {
        tagIds: new Types.ObjectId(tagId)
      }
    },
    session !== undefined ? { session } : {}
  );
};
