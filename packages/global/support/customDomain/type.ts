import z from 'zod';
import { fallbackEnum, strictEnum } from '../../common/zod/enum';

const CustomDomainStatusValues = [
  'active', // confirm to active
  'inactive' // scheduled task find DNS Resolve is down
] as const;

const CustomDomainProviderValues = ['aliyun', 'tencent', 'volcengine'] as const;

export const CustomDomainStatusEnum = strictEnum(CustomDomainStatusValues, {
  reason: '自定义域名状态写契约与持久化强校验，拒绝写入非法状态并保留 Pro Schema .enum 依赖'
});

/** 自定义域名状态读契约（兼容跨版本或历史未知状态，统一回退为 `'unknown'`）。 */
export const CustomDomainStatusReadSchema = fallbackEnum(CustomDomainStatusValues);

export const ProviderEnum = strictEnum(CustomDomainProviderValues, {
  reason:
    '自定义域名 DNS/K8s 提供商写契约与部署强校验，拒绝非法提供商并由 parseApiInput 返回 400，同时保留 Pro Schema .enum 依赖'
});

/** 自定义域名提供商读契约（兼容跨版本新增提供商，统一回退为 `'unknown'`）。 */
export const CustomDomainProviderReadSchema = fallbackEnum(CustomDomainProviderValues);

export const VerifyFileType = z.object({
  path: z.string(),
  content: z.string()
});
export const CustomDomainType = z.object({
  teamId: z.string(),
  domain: z.string(),
  cnameDomain: z.string(),
  status: CustomDomainStatusEnum,
  verifyFile: VerifyFileType.optional(),
  provider: ProviderEnum
});

/** 自定义域名只读列表/详情契约（状态与提供商容错降级为 `'unknown'`，不污染写契约）。 */
export const CustomDomainReadSchema = CustomDomainType.extend({
  status: CustomDomainStatusReadSchema,
  provider: CustomDomainProviderReadSchema
});

export type VerifyFileType = z.infer<typeof VerifyFileType>;
export type CustomDomainType = z.infer<typeof CustomDomainType>;

export type CreateCustomDomainBody = {
  domain: string;
  provider: ProviderEnum;
  cnameDomain: string;
};
export type ProviderEnum = z.infer<typeof ProviderEnum>;
export type CustomDomainStatusEnum = z.infer<typeof CustomDomainStatusEnum>;

export type UpdateDomainVerifyFileBody = {
  domain: string;
  path: string;
  content: string;
};
