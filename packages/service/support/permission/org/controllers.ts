import { injectRepo } from '@fastgpt/dal/db/container';
import type { OrgDTO } from '@fastgpt/dal/db/repos/org/repo.type';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import type { OrgMemberOrgIdDTO } from '@fastgpt/dal/db/repos/orgMember/repo.type';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { orgService } from './service';

/**
 * 兼容未迁入 DAL 的存量 Mongoose 调用方（如非 `.lean()` 文档或测试根用户夹具）在运行时传入 `ObjectId`：
 * 仅将非空对象归一为字符串，保持 `string` 与 `null`/`undefined` 原样透传。
 */
const coerceLegacyEntityId = (value: string): string =>
  value !== null && typeof value === 'object' ? String(value) : value;

/** 查询成员在指定团队内的直属组织关系（仅投影 `_id`/`orgId`）。 */
export const getOrgsByTmbId = async ({
  teamId,
  tmbId
}: {
  teamId: string;
  tmbId: string;
}): Promise<OrgMemberOrgIdDTO[]> =>
  injectRepo(OrgMemberRepoToken).listOrgIdsByTeamAndTmb({
    teamId: coerceLegacyEntityId(teamId),
    tmbId: coerceLegacyEntityId(tmbId)
  });

/** 读取成员所属组织及其父组织；传入 session 时保持与调用方相同的事务视图。 */
export const getOrgIdSetWithParentByTmbId = async ({
  teamId,
  tmbId,
  session
}: {
  teamId: string;
  tmbId: string;
  session?: ClientSession;
}): Promise<Set<string>> =>
  orgService.getOrgIdSetWithParentByTmbId({
    teamId: coerceLegacyEntityId(teamId),
    tmbId: coerceLegacyEntityId(tmbId),
    tx: bridgeClientSessionToDbSession(session, 'main')
  });

/** 创建团队根组织（保持返回单元素数组以兼容存量解构调用方）。 */
export async function createRootOrg({
  teamId,
  session
}: {
  teamId: string;
  session?: ClientSession;
}): Promise<[OrgDTO]> {
  const org = await orgService.createRootOrg({
    teamId: coerceLegacyEntityId(teamId),
    tx: bridgeClientSessionToDbSession(session, 'main')
  });
  return [org];
}
