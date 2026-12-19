import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import type { HybridAuthDefaultGroupSeed } from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';

type MockOceanBaseQueryHandler = Parameters<typeof createMockOceanBaseKysely>[0];
type MockOceanBaseQuery = Parameters<MockOceanBaseQueryHandler>[0];
type MockOceanBaseQueryResult = Awaited<ReturnType<MockOceanBaseQueryHandler>>;

export type MockOwnerAuthIdentity = {
  userId: string;
  teamId: string;
  tmbId: string;
};

export type MockOwnerAuthOceanBaseOptions = {
  memberName?: string;
  teamName?: string;
  username?: string;
  defaultGroup?: HybridAuthDefaultGroupSeed;
  readOnly?: boolean;
  strictUnknownRead?: boolean;
  fallback?: (query: MockOceanBaseQuery, lowerSql: string) => MockOceanBaseQueryResult;
};

/**
 * 构造混合模式下仅供 owner 鉴权读取使用的 OceanBase Mock 执行器：
 * 返回一致的 `team_members`、`teams` 与 `users` 行（传 `defaultGroup` 时一并严格处理 OB-13 的 4 张鉴权表），
 * 其余查询交由调用方 `fallback` 或默认空行处理。
 */
export const createMockOwnerAuthOceanBaseExecutor = (
  owner: MockOwnerAuthIdentity,
  options?: MockOwnerAuthOceanBaseOptions
) =>
  createMockOceanBaseKysely((query) => {
    const lower = query.sql.trim().toLowerCase();
    if (options?.readOnly && !lower.startsWith('select')) {
      throw new Error(`Unexpected OceanBase write during hybrid reject test: ${query.sql}`);
    }
    if (lower.startsWith('select')) {
      if (
        lower.includes('`account_cancellation`') ||
        lower.includes('`team_group_members`') ||
        lower.includes('`team_org_members`')
      ) {
        return { rows: [] };
      }
      if (lower.includes('`team_member_groups`')) {
        if (!options?.defaultGroup) {
          throw new Error(`Unexpected team_member_groups read without default group: ${query.sql}`);
        }
        return {
          rows: [
            {
              _id: options.defaultGroup._id,
              team_id: options.defaultGroup.teamId,
              name: options.defaultGroup.name
            }
          ]
        };
      }
    }
    if (lower.startsWith('select') && lower.includes('from `team_members`')) {
      return {
        rows: [
          {
            _id: owner.tmbId,
            team_id: owner.teamId,
            user_id: owner.userId,
            name: options?.memberName ?? 'Owner',
            is_set_member_name: 1,
            avatar: null,
            role: 'owner',
            status: 'active',
            status_is_null: 0,
            last_switch_time: null
          }
        ]
      };
    }
    if (lower.startsWith('select') && lower.includes('from `teams`')) {
      return {
        rows: [
          {
            _id: owner.teamId,
            name: options?.teamName ?? 'Owner Team',
            owner_id: owner.userId,
            avatar: null,
            create_time: new Date(),
            balance: 0,
            last_export_dataset_time: null,
            last_website_sync_time: null,
            openai_account: null,
            external_workflow_variables: null,
            notification_account: null,
            notification_account_is_null: 0,
            meta: null,
            wecom_corp_id: null,
            wecom_permanent_code: null,
            wecom_license_capacity: null,
            wecom_license_pending_capacity: null,
            delete_time: null
          }
        ]
      };
    }
    if (lower.startsWith('select') && lower.includes('from `users`')) {
      return {
        rows: [{ _id: owner.userId, username: options?.username ?? `owner-${owner.userId}` }]
      };
    }
    if (options?.fallback) return options.fallback(query, lower);
    if (options?.strictUnknownRead) {
      throw new Error(`Unexpected OceanBase read during hybrid reject test: ${query.sql}`);
    }
    return { rows: [] };
  });
