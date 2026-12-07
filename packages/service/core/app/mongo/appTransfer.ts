import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  TransferredResourceItem,
  TransferredResourceKind
} from '@fastgpt/global/support/user/team/type';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoApp } from '../schema';

const mapAppTypeToTransferredKind = (type: AppTypeEnum): TransferredResourceKind | null => {
  if (type === AppTypeEnum.hidden) return null;
  if (type === AppTypeEnum.simple || type === AppTypeEnum.chatAgent) return 'agent';
  if (type === AppTypeEnum.workflow) return 'workflow';
  if (type === AppTypeEnum.folder) return 'appFolder';
  if (type === AppTypeEnum.toolFolder) return 'toolFolder';
  return 'plugin';
};

/** 将离职成员在团队内拥有的全部应用转移给目标成员，返回已转移 ID 及未删除且可见资源的通知清单。 */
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
}): Promise<{ ids: string[]; resources: TransferredResourceItem[] }> => {
  const session = bridgeDbSessionToClientSession(tx);
  const sessionOpts = session ? { session } : undefined;
  const rows = await MongoApp.find(
    { teamId, tmbId: fromTmbId },
    '_id name type deleteTime',
    sessionOpts
  ).lean();
  const ids = rows.map((app) => normalizeEntityId(String(app._id)));
  if (ids.length > 0) {
    await MongoApp.updateMany(
      { teamId, _id: { $in: ids }, tmbId: fromTmbId },
      { $set: { tmbId: toTmbId } },
      sessionOpts
    );
  }
  const resources: TransferredResourceItem[] = [];
  for (const app of rows) {
    if (app.deleteTime !== null && app.deleteTime !== undefined) continue;
    const kind = mapAppTypeToTransferredKind(app.type);
    if (kind) resources.push({ kind, name: app.name });
  }
  return { ids, resources };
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
