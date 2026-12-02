import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { Types } from '../../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { MongoGroupMemberModel } from '../groupMemberSchema';
import { MongoMemberGroupModel } from '../memberGroupSchema';

/** 将离职成员在当前团队内担任 owner 的成员组所有权转移给目标成员，并清理旧 owner 行防止双 owner。 */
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
}): Promise<void> => {
  const session = bridgeDbSessionToClientSession(tx);
  const ownedMemberRows = await MongoGroupMemberModel.find(
    { tmbId: fromTmbId, role: GroupMemberRole.owner },
    'groupId',
    session ? { session } : undefined
  ).lean();
  if (ownedMemberRows.length === 0) return;

  const candidateGroupIds = Array.from(
    new Set(ownedMemberRows.map((row) => normalizeEntityId(String(row.groupId))).filter(Boolean))
  );
  const teamGroups = await MongoMemberGroupModel.find(
    { _id: { $in: candidateGroupIds }, teamId },
    '_id',
    session ? { session } : undefined
  ).lean();
  if (teamGroups.length === 0) return;

  const ownedGroupIds = teamGroups.map((group) => new Types.ObjectId(String(group._id)));
  await MongoGroupMemberModel.bulkWrite(
    ownedGroupIds.map((groupId) => ({
      updateOne: {
        filter: {
          groupId,
          tmbId: new Types.ObjectId(toTmbId)
        },
        update: {
          $set: { role: GroupMemberRole.owner }
        },
        upsert: true
      }
    })),
    session ? { session } : undefined
  );
  await MongoGroupMemberModel.deleteMany(
    {
      groupId: { $in: ownedGroupIds },
      tmbId: fromTmbId
    },
    session ? { session } : undefined
  );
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
  const session = bridgeDbSessionToClientSession(tx);
  const groupIdSet = new Set<string>();

  const memberRows = await MongoGroupMemberModel.find(
    { tmbId },
    'groupId',
    session ? { session } : undefined
  ).lean();
  if (memberRows.length > 0) {
    const candidateGroupIds = Array.from(
      new Set(memberRows.map((row) => normalizeEntityId(String(row.groupId))).filter(Boolean))
    );
    const teamGroups = await MongoMemberGroupModel.find(
      { _id: { $in: candidateGroupIds }, teamId },
      '_id',
      session ? { session } : undefined
    ).lean();
    for (const group of teamGroups) {
      groupIdSet.add(normalizeEntityId(String(group._id)));
    }
  }

  const defaultGroup = await MongoMemberGroupModel.findOne(
    { teamId, name: DefaultGroupName },
    '_id',
    session ? { session } : undefined
  ).lean();
  if (defaultGroup?._id) {
    groupIdSet.add(normalizeEntityId(String(defaultGroup._id)));
  }

  return Array.from(groupIdSet);
};
