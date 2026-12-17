import z from 'zod';
import { strictEnum } from '../../common/zod/enum';
import { ApiKeyTypeEnum } from './constants';
import { ObjectIdSchema } from '../../common/type/mongo';

export const ApiKeyTypeSchema = strictEnum(ApiKeyTypeEnum, {
  reason:
    'API Key 凭证类型直接决定个人全量权限与单应用隔离边界，写路径/筛选/持久化/鉴权响应均须严格校验并 fail-closed'
}).meta({
  description: '密钥类型：personal 为个人凭证，app 为绑定应用的对话凭证',
  example: ApiKeyTypeEnum.personal
});

export const ApiKeyScopeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(ApiKeyTypeEnum.personal),
    // 历史 appId 只作为 completions 默认目标，不参与个人凭证的授权范围判断。
    defaultAppId: ObjectIdSchema.optional()
  }),
  z.object({
    type: z.literal(ApiKeyTypeEnum.app),
    appId: ObjectIdSchema
  })
]);
export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;

/** 审计只记录凭证元信息，禁止包含明文 Key。交接沿用更新事件并记录前后归属。 */
export type ApiKeyAuditParams = {
  name?: string;
  keyName: string;
  keyId?: string;
  keyType?: ApiKeyTypeEnum;
  appId?: string;
  fromTmbId?: string;
  toTmbId?: string;
};
