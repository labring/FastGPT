import { injectRepo } from '@fastgpt/dal/db/container';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { serviceEnv } from '../../env';
import { buildTeamMemberNameSortKey } from './team/sortKey';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { delay } from '@fastgpt/global/common/system/utils';
import { createDefaultTeam } from './team/controller';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getLogger, LogCategories } from '../../common/logger';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';

const logger = getLogger(LogCategories.SYSTEM);
const systemUserLease = new LeaseCache();

const SYSTEM_USER_INIT_LEASE_KEY = 'system-user-init';
const LEASE_TTL_MS = 60 * 1000;
const LEASE_RENEW_INTERVAL_MS = 10 * 1000;
const WAIT_POLL_INTERVAL_MS = 1000;

/** root 初始密码固定值。 */
const DEFAULT_ROOT_PASSWORD = '123456';

/**
 * 解析环境变量中配置的内置 Agent 用户名列表。
 * 空白项会被自动剔除并去除前后空格。
 */
const getConfiguredAgentUsernames = (): string[] =>
  (serviceEnv.AGENT_USERS ?? '')
    .split(',')
    .map((username) => username.trim())
    .filter(Boolean);

/**
 * 获取固化的内置 Agent 用户 teamMember ID 只读集合。
 *
 * 为防止初始化未完成时发生权限穿透，若缓存尚未就绪将直接抛出异常（Fail-Closed 原则）。
 */
export const getAgentUserTmbIds = (): ReadonlySet<string> => {
  if (!global.agentUserTmbIds) {
    throw new Error('Agent user memberships have not been initialized');
  }
  return global.agentUserTmbIds;
};

/**
 * 判断指定团队成员 ID 是否属于内置 Agent 开发者账号。
 *
 * 供下游应用/资源鉴权链路调用：当应用创建者属于内置 Agent 用户时，
 * root 用户与团队 owner 不再默认拥有该应用的 owner 特权，必须走常规 ACL 鉴权。
 *
 * @param tmbId 待检查的团队成员 ID（支持 ObjectId、字符串或空值）
 * @returns 当且仅当 tmbId 存在且命中已固化的 Agent 用户 ID 集合时返回 true
 */
export const checkIsAgentUser = (tmbId: string | unknown): boolean => {
  if (!tmbId) return false;
  return getAgentUserTmbIds().has(String(tmbId));
};

/**
 * 实际执行用户创建的内部逻辑（在获取到 lease 后由胜出者执行）。
 */
const executeSystemUserCreation = async (): Promise<void> => {
  const agentUsernames = getConfiguredAgentUsernames();
  const defaultAgentPassword = serviceEnv.DEFAULT_AGENT_PSW;
  if (agentUsernames.length > 0 && !defaultAgentPassword) {
    throw new Error('DEFAULT_AGENT_PSW is required when AGENT_USERS is configured');
  }

  let isRootCreated = false;

  const { agentUserTmbIds } = await runInTransaction(
    async (tx) => {
      const userRepo = injectRepo(UserRepoToken);

      // 1. 初始化 root 用户与默认团队
      const rootUserId = await userRepo.findIdByUsername({ username: 'root', tx });
      const rootUId = await (async () => {
        if (rootUserId) {
          // 旧库中 root 缺少持久化状态时也需首次进入激活流程；已保存为 active 的 root 不受重启影响。
          await userRepo.markInactiveIfStatusMissing({ id: rootUserId, tx });
          return rootUserId;
        } else {
          const createdRoot = await userRepo.create({
            data: {
              username: 'root',
              password: hashStr(DEFAULT_ROOT_PASSWORD),
              status: UserStatusEnum.inactive
            },
            tx
          });
          isRootCreated = true;
          return createdRoot._id;
        }
      })();

      const defaultTeam = await createDefaultTeam({ userId: rootUId, tx });
      if (!defaultTeam?.teamId) {
        throw new Error('Default team creation failed or root team not found');
      }
      const rootTeamId = String(defaultTeam.teamId);

      // 2. 若未配置 Agent 用户，直接返回空集合
      if (agentUsernames.length === 0) {
        return {
          agentUserTmbIds: new Set<string>()
        };
      }

      // 3. 批量检查并创建 Agent 用户
      const existingUsers = await userRepo.listUsernamesByUsernames({
        usernames: agentUsernames,
        tx
      });
      const existingUsernameSet = new Set(existingUsers.map((u) => u.username));
      const missingUsernames = agentUsernames.filter((name) => !existingUsernameSet.has(name));

      if (missingUsernames.length > 0) {
        const hashedPassword = hashStr(defaultAgentPassword!);
        const createdUsers = await userRepo.createMany({
          items: missingUsernames.map((username) => ({
            username,
            password: hashedPassword
          })),
          tx
        });

        const now = new Date();
        await injectRepo(TeamMemberRepoToken).createMany({
          items: createdUsers.map((user) => ({
            teamId: rootTeamId,
            userId: user._id,
            name: user.username,
            nameSortKey: buildTeamMemberNameSortKey(user.username),
            isSetMemberName: true,
            status: TeamMemberStatusEnum.active,
            createTime: now
          })),
          tx
        });

        logger.info('Agent users created', {
          createdCount: missingUsernames.length,
          missingUsernames
        });
      }

      // 4. 查询 root 团队下全部 agent 用户并返回
      const allAgentUsers = await userRepo.listUsernamesByUsernames({
        usernames: agentUsernames,
        tx
      });
      const allAgentUserIds = allAgentUsers.map((user) => user._id);
      const teamMemberIds = await injectRepo(TeamMemberRepoToken).listIdsByTeamAndUserIds({
        teamId: rootTeamId,
        userIds: allAgentUserIds,
        tx
      });

      return {
        agentUserTmbIds: new Set(teamMemberIds)
      };
    },
    {
      // User、Team、TeamMember、MemberGroup、ResourcePermission 与 Org 均已支持 OceanBase，移除 Phase 1A commit-only timeoutScope 防止 OB 事务报错。
      repos: [
        UserRepoToken,
        TeamRepoToken,
        TeamMemberRepoToken,
        MemberGroupRepoToken,
        ResourcePermissionRepoToken,
        OrgRepoToken
      ]
    }
  );

  global.agentUserTmbIds = agentUserTmbIds;

  logger.info('Root and agent users initialized', {
    username: 'root',
    rootCreated: isRootCreated,
    agentUserCount: agentUsernames.length
  });
};

/**
 * 初始化系统用户（包含 root 超级管理员与内置 agent 开发用户）。
 *
 * 跨节点串行保证：
 * 1. 多个节点并发启动时竞争 Redis 分布式租约（LeaseCache）；
 * 2. 租约持有者在执行初始化期间每 10 秒自动续期，TTL 为 60 秒；
 * 3. 未获得租约的节点（抛出 RedisLeaseUnavailableError）进入轮询等待；
 * 4. 租约释放后，等待节点直接从数据库同步最新数据至全局缓存，保证全节点状态一致。
 */
export const initSystemUser = async (): Promise<void> => {
  while (true) {
    try {
      await systemUserLease.withLease({
        key: SYSTEM_USER_INIT_LEASE_KEY,
        label: 'system user initialization',
        ttlMs: LEASE_TTL_MS,
        renewIntervalMs: LEASE_RENEW_INTERVAL_MS,
        fn: async () => {
          await executeSystemUserCreation();
        }
      });
      return;
    } catch (error) {
      // 被其他节点抢占了 lease，需要等待。
      if (error instanceof RedisLeaseUnavailableError) {
        logger.info('Waiting for system user initialization lease held by another node...');
        await delay(WAIT_POLL_INTERVAL_MS);
        continue;
      }

      logger.error('Root or agent users initialization failed', { error });
      throw new Error('Root or agent users initialization failed', { cause: error });
    }
  }
};
