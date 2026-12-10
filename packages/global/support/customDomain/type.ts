import z from 'zod';
import { fallbackEnum, strictEnum } from '../../common/zod/enum';

export const CustomDomainStatusEnum = fallbackEnum(
  [
    'active', // confirm to active
    'inactive' // scheduled task find DNS Resolve is down
  ],
  'inactive'
);

export const ProviderEnum = strictEnum(['aliyun', 'tencent', 'volcengine'], {
  reason: '自定义域名 DNS 服务商写契约与 SDK 路由强校验'
});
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
