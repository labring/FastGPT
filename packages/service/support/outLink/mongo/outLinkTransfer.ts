import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { MongoOutLink } from '../schema';

type FindAppOwnersFn = (params: {
  teamId: string;
  appIds: string[];
  tx?: DbSession;
}) => Promise<Map<string, string>>;

/**
 * 转移离职成员创建的分享外链：
 * - 属于已转移自有应用的外链直接归属给目标接收人；
 * - 属于他人应用的残余外链按应用当前 owner 分别交接，避免分享链接因离职/注销失效。
 */
export const transferMemberOutLinks = async ({
  teamId,
  fromTmbId,
  toTmbId,
  ownedAppIds,
  findAppOwners,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  ownedAppIds: string[];
  findAppOwners: FindAppOwnersFn;
  tx?: DbSession;
}): Promise<void> => {
  const session = bridgeDbSessionToClientSession(tx);
  const normalizedFrom = normalizeEntityId(fromTmbId);

  if (ownedAppIds.length > 0) {
    await MongoOutLink.updateMany(
      {
        teamId,
        tmbId: normalizedFrom,
        appId: { $in: ownedAppIds }
      },
      {
        $set: { tmbId: toTmbId }
      },
      session ? { session } : undefined
    );
  }

  const remainingOutLinks = await MongoOutLink.find(
    { teamId, tmbId: normalizedFrom },
    '_id appId',
    session ? { session } : undefined
  ).lean();
  if (remainingOutLinks.length === 0) return;

  const boundAppIds = Array.from(
    new Set(remainingOutLinks.map((link) => normalizeEntityId(String(link.appId))).filter(Boolean))
  );
  const appOwnerMap = await findAppOwners({ teamId, appIds: boundAppIds, tx });

  const outLinkOps = remainingOutLinks.flatMap((link) => {
    const nextOwnerId = appOwnerMap.get(normalizeEntityId(String(link.appId)));
    if (!nextOwnerId || nextOwnerId === normalizedFrom) return [];
    return [
      {
        updateOne: {
          filter: { _id: link._id, teamId, tmbId: normalizedFrom },
          update: { $set: { tmbId: nextOwnerId } }
        }
      }
    ];
  });

  if (outLinkOps.length > 0) {
    await MongoOutLink.bulkWrite(outLinkOps, session ? { session } : undefined);
  }
};
