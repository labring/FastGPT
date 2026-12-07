import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import type { TransferredResourceItem } from '@fastgpt/global/support/user/team/type';
import { Types } from '../../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { MongoGroupMemberModel } from '../groupMemberSchema';
import { MongoMemberGroupModel } from '../memberGroupSchema';

const findTeamGroups = async ({
  teamId,
  memberFilter,
  tx
}: {
  teamId: string;
  memberFilter: Record<string, unknown>;
  tx?: DbSession;
}): Promise<Array<{ id: string; name: string }>> => {
  const session = bridgeDbSessionToClientSession(tx);
  const sessionOpts = session ? { session } : undefined;
  const rows = await MongoGroupMemberModel.find(memberFilter, 'groupId', sessionOpts).lean();
  if (rows.length === 0) return [];
  const candidateIds = Array.from(
    new Set(rows.map((row) => normalizeEntityId(String(row.groupId))).filter(Boolean))
  );
  const groups = await MongoMemberGroupModel.find(
    { _id: { $in: candidateIds }, teamId },
    '_id name',
    sessionOpts
  ).lean();
  return groups.map((group) => ({ id: normalizeEntityId(String(group._id)), name: group.name }));
};

/** 将离职成员在当前团队内担任 owner 的成员组所有权转移给目标成员，清理旧 owner 行并返回已转移群组清单。 */
export const transferOwnedMemberGroups = async ({
  teamId,
  fromTmbId,
  toTmbId,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  tx?: DbSession;
}): Promise<TransferredResourceItem[]> => {
  const groups = await findTeamGroups({
    teamId,
    memberFilter: { tmbId: fromTmbId, role: GroupMemberRole.owner },
    tx
  });
  if (groups.length === 0) return [];

  const session = bridgeDbSessionToClientSession(tx);
  const sessionOpts = session ? { session } : undefined;
  const ownedGroupIds = groups.map(({ id }) => new Types.ObjectId(id));
  await MongoGroupMemberModel.bulkWrite(
    ownedGroupIds.map((groupId) => ({
      updateOne: {
        filter: { groupId, tmbId: new Types.ObjectId(toTmbId) },
        update: { $set: { role: GroupMemberRole.owner } },
        upsert: true
      }
    })),
    sessionOpts
  );
  await MongoGroupMemberModel.deleteMany(
    { groupId: { $in: ownedGroupIds }, tmbId: fromTmbId },
    sessionOpts
  );
  return groups.map(({ name }) => ({ kind: 'group', name }));
};

/**
 * 读取成员在当前团队内的有效成员组 ID（含已存在的团队默认组），用于交接合并权限前核对继承授权。
 * 保持纯只读，不因默认组尚未初始化而在交接事务内写入默认组。
 */
export const findMemberGroupIds = async ({
  teamId,
  tmbId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx?: DbSession;
}): Promise<string[]> => {
  const groupIdSet = new Set(
    (await findTeamGroups({ teamId, memberFilter: { tmbId }, tx })).map(({ id }) => id)
  );
  const session = bridgeDbSessionToClientSession(tx);
  const defaultGroup = await MongoMemberGroupModel.findOne(
    { teamId, name: DefaultGroupName },
    '_id',
    session ? { session } : undefined
  ).lean();
  if (defaultGroup?._id) groupIdSet.add(normalizeEntityId(String(defaultGroup._id)));
  return Array.from(groupIdSet);
};
