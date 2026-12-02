import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoApp } from '../schema';

/** 将离职成员在团队内拥有的全部应用转移给目标成员，并返回已转移的应用 ID 列表。 */
export const transferMemberApps = async ({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  tx?: DbSession;
}): Promise<string[]> => {
  const session = bridgeDbSessionToClientSession(tx);
  const ownedApps = await MongoApp.find(
    { teamId, tmbId: fromTmbId },
    '_id',
    session ? { session } : undefined
  ).lean();
  const ownedAppIds = ownedApps.map((app) => normalizeEntityId(String(app._id)));

  if (ownedAppIds.length > 0) {
    await MongoApp.updateMany(
      {
        teamId,
        _id: { $in: ownedAppIds },
        tmbId: fromTmbId
      },
      {
        $set: { tmbId: toTmbId }
      },
      session ? { session } : undefined
    );
  }

  return ownedAppIds;
};

/** 批量查询未删除应用的当前负责人映射（appId -> ownerTmbId）。 */
export const findActiveAppOwnersByIds = async ({
  teamId,
  appIds,
  tx
}: {
  teamId: string;
  appIds: string[];
  tx?: DbSession;
}): Promise<Map<string, string>> => {
  const uniqueIds = Array.from(new Set(appIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const session = bridgeDbSessionToClientSession(tx);
  const apps = await MongoApp.find(
    { teamId, _id: { $in: uniqueIds }, deleteTime: null },
    '_id tmbId',
    session ? { session } : undefined
  ).lean();

  return new Map(
    apps.map((app) => [normalizeEntityId(String(app._id)), normalizeEntityId(String(app.tmbId))])
  );
};
