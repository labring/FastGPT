import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

type FindAppOwnersFn = (params: {
  teamId: string;
  appIds: string[];
  tx?: DbSession;
}) => Promise<Map<string, string>>;

type TransferMemberOutLinksRepo = Pick<
  OutLinkRepository,
  'transferOwnerByApps' | 'findOwnerTransferCandidates' | 'transferOwnerByIds'
>;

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
  tx,
  outLinkRepo = injectRepo(OutLinkRepoToken)
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  ownedAppIds: string[];
  findAppOwners: FindAppOwnersFn;
  tx?: DbSession;
  outLinkRepo?: TransferMemberOutLinksRepo;
}): Promise<void> => {
  const normalizedFrom = normalizeEntityId(fromTmbId);

  if (ownedAppIds.length > 0) {
    await outLinkRepo.transferOwnerByApps({
      teamId,
      fromTmbId: normalizedFrom,
      toTmbId,
      appIds: ownedAppIds,
      tx
    });
  }

  const remainingOutLinks = await outLinkRepo.findOwnerTransferCandidates({
    teamId,
    tmbId: normalizedFrom,
    tx
  });
  if (remainingOutLinks.length === 0) return;

  const boundAppIds = Array.from(
    new Set(remainingOutLinks.map((link) => normalizeEntityId(link.appId)).filter(Boolean))
  );
  const appOwnerMap = await findAppOwners({ teamId, appIds: boundAppIds, tx });

  const idsByNextOwner = new Map<string, string[]>();
  for (const link of remainingOutLinks) {
    const nextOwnerId = appOwnerMap.get(normalizeEntityId(link.appId));
    if (!nextOwnerId) continue;
    const normalizedNextOwner = normalizeEntityId(nextOwnerId);
    if (normalizedNextOwner === normalizedFrom) continue;
    const group = idsByNextOwner.get(normalizedNextOwner) ?? [];
    group.push(link._id);
    idsByNextOwner.set(normalizedNextOwner, group);
  }

  for (const [nextTmbId, ids] of idsByNextOwner) {
    await outLinkRepo.transferOwnerByIds({
      teamId,
      ids,
      expectedTmbId: normalizedFrom,
      nextTmbId,
      tx
    });
  }
};
