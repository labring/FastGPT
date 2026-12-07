import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { ApiKeyAuditParams } from '@fastgpt/global/support/openapi/schema';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { type ClientSession } from '../../common/mongo';
import {
  bridgeClientSessionToDbSession,
  bridgeDbSessionToClientSession
} from '../../common/mongo/sessionRun';
import { MongoApp } from '../../core/app/schema';
import { MongoTeamMember } from '../user/team/teamMemberSchema';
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
  if (tx !== undefined && session !== undefined && bridgeDbSessionToClientSession(tx) !== session) {
    throw new Error('Conflicting transaction session and tx passed to transferAppApiKeys');
  }
  const activeSession = session ?? bridgeDbSessionToClientSession(tx);
  const activeTx = tx ?? (session ? bridgeClientSessionToDbSession(session, 'main') : undefined);
  if (!fromTmbIds.length || appIds?.length === 0) return [];
  const normalizedFromTmbIds = fromTmbIds.map((id) => normalizeEntityId(String(id)));
  const openApiRepo = injectRepo(OpenApiRepoToken);
  const keys = await openApiRepo.findAppKeysForTransfer({
    teamId,
    tmbIds: normalizedFromTmbIds,
    appIds,
    tx: activeTx
  });
  if (keys.length === 0) return [];

  const targetAppIds = keys.map((key) => key.appId).filter((id): id is string => Boolean(id));
  const apps =
    targetAppIds.length > 0
      ? await MongoApp.find(
          { teamId, _id: { $in: targetAppIds }, deleteTime: null },
          '_id tmbId',
          activeSession ? { session: activeSession } : undefined
        ).lean()
      : [];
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
    const appId = key.appId;
    const nextOwner = appId ? appMap.get(appId) : undefined;
    if (!appId || !nextOwner || !ownerIds.has(nextOwner)) {
      throw new Error('Application Key owner is invalid');
    }
    if (nextOwner === key.tmbId) continue;
    const updated = await openApiRepo.transferAppKeyOwner({
      id: key._id,
      teamId,
      expectedTmbId: key.tmbId,
      expectedAppId: appId,
      nextTmbId: nextOwner,
      tx: activeTx
    });
    if (!updated) throw new Error('Application Key ownership changed');
    changes.push({
      keyId: key._id,
      keyName: key.name,
      keyType: ApiKeyTypeEnum.app,
      appId,
      fromTmbId: key.tmbId,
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
