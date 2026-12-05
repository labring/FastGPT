import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  resolveDomainEffectiveConfig,
  type SystemInstanceConfigDomainKey
} from '@fastgpt/global/common/system/config/schema';
import { systemInstanceConfigScopeSchemaMap } from '@fastgpt/global/common/system/config/scopes';
import { decryptDomainSecrets } from './secrets';

/**
 * Service 层实例配置 overrides 写入前域结构与业务生效配置校验。
 *
 * 先解密密文凭据再执行 `systemInstanceConfigScopeSchemaMap` 或 `resolveDomainEffectiveConfig` 校验；
 * DAL 集合 Schema 仅保留基础持久化约束，避免 `@fastgpt/dal` 反向依赖 `@fastgpt/service` 加解密实现。
 */
export const validateSystemInstanceConfigOverrides = ({
  domain,
  overrides
}: {
  domain: string;
  overrides: unknown;
}): void => {
  if (Object.hasOwn(systemInstanceConfigScopeSchemaMap, domain)) {
    const scope = domain as keyof typeof systemInstanceConfigScopeSchemaMap;
    const plain = decryptDomainSecrets(scope, overrides);
    systemInstanceConfigScopeSchemaMap[scope].parse(plain);
    return;
  }

  if (SYSTEM_INSTANCE_CONFIG_DOMAINS.includes(domain as SystemInstanceConfigDomainKey)) {
    const businessDomain = domain as SystemInstanceConfigDomainKey;
    const plain = decryptDomainSecrets(businessDomain, overrides);
    resolveDomainEffectiveConfig({
      domain: businessDomain,
      overrides: plain
    });
    return;
  }

  throw new Error(`Invalid system instance config domain: ${domain}`);
};
