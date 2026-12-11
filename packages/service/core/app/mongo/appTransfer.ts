import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { UnknownEnumValue } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  TransferredResourceItem,
  TransferredResourceKind
} from '@fastgpt/global/support/user/team/type';

const mapAppTypeToTransferredKind = (
  type: AppTypeEnum | UnknownEnumValue
): TransferredResourceKind | null => {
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
  const appRepo = injectRepo(AppRepoToken);
  const rows = await appRepo.listTransferItemsByOwner({
    teamId: String(teamId),
    tmbId: String(fromTmbId),
    tx
  });
  const ids = rows.map((app) => normalizeEntityId(app._id));
  if (ids.length > 0) {
    await appRepo.transferOwnerByIds({
      teamId: String(teamId),
      fromTmbId: String(fromTmbId),
      toTmbId: String(toTmbId),
      appIds: ids,
      tx
    });
  }
  const resources: TransferredResourceItem[] = [];
  for (const app of rows) {
    if (app.deleted) continue;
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

  const apps = await injectRepo(AppRepoToken).listOwnerRefsByTeam({
    teamId: String(teamId),
    ids: uniqueIds,
    activeOnly: true,
    tx
  });

  const ownerMap = new Map<string, string>();
  for (const app of apps) {
    if (app.tmbId !== undefined) {
      ownerMap.set(normalizeEntityId(app._id), normalizeEntityId(app.tmbId));
    }
  }
  return ownerMap;
};
