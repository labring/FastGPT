import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  OutLinkListQuerySchema,
  OutLinkListResponseSchema,
  type OutLinkListResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { normalizeShareOutLinkAllowAnonymous } from '@fastgpt/service/support/outLink/compatibility';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { fallbackEnum, UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  WechatAppSchema,
  WechatConnectionErrorReadSchema,
  WechatConnectionStatusValues
} from '@fastgpt/global/support/outLink/type';

// 历史连接记录逐字段降级，读取不到 token 时仍保留可识别的状态和错误原因。
// Expand-Contract 阶段 1：已发布 v4.18.1 微信列表页 renderStatus 仅映射 'online' | 'offline' | 'error'，
// 返回 'unknown' 会导致升级窗口内未刷新的旧标签页抛出 TypeError。本版本服务端暂将未知存储状态收敛为非活跃 'offline'，
// 新版前端读边界与列表 UI 已先兼容 'unknown'；待客户端完成一个版本升级窗口后再切回 WechatAppSchema.shape.status。
const StoredWechatListAppSchema = WechatAppSchema.pick({ token: true }).extend({
  status: fallbackEnum(WechatConnectionStatusValues, 'offline'),
  token: WechatAppSchema.shape.token.catch(''),
  lastError: WechatConnectionErrorReadSchema
});

// 查询应用的所有 OutLink
export async function handler(req: ApiRequestProps): Promise<OutLinkListResponseType> {
  const { appId, type } = parseApiInput({
    req,
    querySchema: OutLinkListQuerySchema
  }).query;
  await authApp({
    req,
    authToken: true,
    appId,
    per: ManagePermissionVal
  });

  // 跨版本查询未注册渠道类型时，在完成鉴权后返回空列表，避免非预期 400/500。
  if (type === UNKNOWN_ENUM_VALUE) {
    return [];
  }

  const result = await injectRepo(OutLinkRepoToken).listByAppAndType({
    appId,
    type
  });
  // 历史记录未落库 limit 字段时在列表响应边界补回原 Mongoose 默认限制对象，不改变运行时跳过限流语义。
  const withListDefaultLimit = <T extends { limit?: unknown }>(item: T) =>
    item.limit === undefined ? { ...item, limit: {} } : item;

  // 配置列表只返回已保存的偏好，套餐约束由聊天初始化时计算，不在读取时修改记录。
  return OutLinkListResponseSchema.parse(
    type === PublishChannelEnum.share
      ? result.map((item) => withListDefaultLimit(normalizeShareOutLinkAllowAnonymous(item)))
      : result.map(({ allowAnonymous: _allowAnonymous, isShowBrand: _isShowBrand, ...item }) => {
          const normalizedItem = withListDefaultLimit(item);
          if (normalizedItem.type === PublishChannelEnum.mcp) {
            return { ...normalizedItem, showCite: false };
          }
          if (normalizedItem.type !== PublishChannelEnum.wechat) return normalizedItem;

          const { data: app } = StoredWechatListAppSchema.safeParse(normalizedItem.app);
          const status = app?.status ?? 'offline';
          return {
            ...normalizedItem,
            // 升级时按同版本 App 切换。旧写实例会将此摘要写回连接配置，发布时需避免新旧实例混跑。
            app: {
              status,
              isBound: Boolean(app?.token),
              errorReason: status === 'error' ? app?.lastError : undefined
            }
          };
        })
  );
}

export default NextAPI(handler);
