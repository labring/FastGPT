import z from 'zod';
import { SANDBOX_IMAGE_REFERENCE_RE } from '../../../../core/ai/sandbox/constants';
import { OpenSandboxRuntimeWriteSchema } from '../../../../core/ai/sandbox/type';
import { SANDBOX_VOLUME_NAME_RE } from '../../../../core/ai/sandbox/volume';
import { isValidHttpUrl, isValidServiceBaseUrl } from '../../../string/url';
import { nonNegativeInteger, positiveInteger, positiveNumber, textWithDefault } from './primitives';

/** 两类子服务均从此基地址追加固定路由；空值表示尚未配置。 */
const serviceBaseUrl = z
  .string()
  .trim()
  .refine((value) => value === '' || isValidServiceBaseUrl(value), {
    message: 'Expected an HTTP(S) base URL without credentials, query or fragment'
  })
  .default('');

/** 沙箱容器出网代理地址；留空表示不注入，允许合法 http/https 地址及账密。 */
const sandboxOutboundProxyUrl = z
  .string()
  .trim()
  .refine((value) => value === '' || isValidHttpUrl(value), {
    message: 'Expected a valid http:// or https:// proxy URL'
  })
  .default('');

const McpSubserviceConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  sseProxyUrl: serviceBaseUrl
});

const CodeSandboxSubserviceConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  url: serviceBaseUrl,
  token: textWithDefault()
});

/** 浏览器代理统一配置；空值允许先保存禁用状态，启用时由共享终审和启动边界检查完整性。 */
export const AgentSandboxProxyConfigSchema = z.strictObject({
  wsUrl: z.union([z.url({ protocol: /^wss?$/ }), z.literal('')]).default(''),
  previewUrl: z.union([z.url({ protocol: /^https?$/ }), z.literal('')]).default(''),
  secret: textWithDefault()
});

export const DEFAULT_SANDBOX_VOLUME_NAME_PREFIX = 'fastgpt-session';
export const SANDBOX_LIFECYCLE_CONCURRENCY_MIN = 1;
export const SANDBOX_LIFECYCLE_CONCURRENCY_MAX = 100;
export const DEFAULT_SANDBOX_LIFECYCLE_CONCURRENCY = 10;

/** 沙盒持久卷前缀校验：拼接后需满足 DNS label 规范且留出 sandboxId 后缀空间。 */
export const AgentSandboxVolumeNamePrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(SANDBOX_VOLUME_NAME_RE, {
    message: 'Volume name prefix must use lowercase alphanumeric characters and hyphens'
  });

const AgentSandboxSubserviceConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  proxy: AgentSandboxProxyConfigSchema.prefault({}),
  common: z
    .strictObject({
      cpuCount: positiveNumber(1),
      memoryMiB: positiveInteger(2048),
      storageSizeGi: positiveInteger(1),
      devStorageSizeGi: positiveInteger(1),
      suspendMinutes: positiveInteger(60),
      archiveInactiveDays: positiveInteger(7),
      maxEditDebug: nonNegativeInteger(100),
      // 单团队活跃实例配额；null 表示不限制
      maxPerTeam: z.number().int().positive().nullable().default(null),
      // 后台生命周期与回收任务并发上限（归档、停机、删除、超时恢复与孤儿对账共用）
      lifecycleConcurrency: z
        .number()
        .int()
        .min(SANDBOX_LIFECYCLE_CONCURRENCY_MIN)
        .max(SANDBOX_LIFECYCLE_CONCURRENCY_MAX)
        .default(DEFAULT_SANDBOX_LIFECYCLE_CONCURRENCY),
      npmRegistry: textWithDefault(),
      pypiIndexUrl: textWithDefault(),
      aptMirror: textWithDefault(),
      httpProxy: sandboxOutboundProxyUrl,
      httpsProxy: sandboxOutboundProxyUrl,
      noProxy: textWithDefault()
    })
    .prefault({}),
  opensandbox: z
    .strictObject({
      baseUrl: serviceBaseUrl,
      apiKey: textWithDefault(),
      runtime: OpenSandboxRuntimeWriteSchema.default('docker'),
      cpuOvercommitFactor: z.number().min(1).default(1),
      memoryOvercommitFactor: z.number().min(1).default(1),
      enableDynamicPvcResize: z.boolean().default(false),
      image: textWithDefault(),
      useServerProxy: z.boolean().default(true),
      enableUpstreamProxy: z.boolean().default(false),
      volumeManagerUrl: serviceBaseUrl,
      volumeManagerToken: textWithDefault(),
      volumeNamePrefix: AgentSandboxVolumeNamePrefixSchema.default(
        DEFAULT_SANDBOX_VOLUME_NAME_PREFIX
      )
    })
    .prefault({})
});

export const SubserviceConfigBaseSchema = z.strictObject({
  codeSandbox: CodeSandboxSubserviceConfigSchema.prefault({}),
  agentSandbox: AgentSandboxSubserviceConfigSchema.prefault({}),
  mcp: McpSubserviceConfigSchema.prefault({})
});

export const SubserviceConfigSchema = SubserviceConfigBaseSchema.superRefine((subservice, ctx) => {
  const { agentSandbox } = subservice;

  // 启用 Agent Sandbox 依赖完整代理配置与 OpenSandbox 必填运行凭据，必须在保存前拒绝不完整状态。
  if (agentSandbox.enabled) {
    for (const key of ['wsUrl', 'previewUrl', 'secret'] as const) {
      if (!agentSandbox.proxy[key].trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['agentSandbox', 'proxy', key],
          message: `${key} is required when Agent Sandbox is enabled`
        });
      }
    }

    for (const key of [
      'baseUrl',
      'apiKey',
      'image',
      'volumeManagerUrl',
      'volumeManagerToken'
    ] as const) {
      if (!agentSandbox.opensandbox[key].trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['agentSandbox', 'opensandbox', key],
          message: `${key} is required when Agent Sandbox is enabled`
        });
      }
    }

    const trimmedImage = agentSandbox.opensandbox.image.trim();
    if (trimmedImage && !SANDBOX_IMAGE_REFERENCE_RE.test(trimmedImage)) {
      ctx.addIssue({
        code: 'custom',
        path: ['agentSandbox', 'opensandbox', 'image'],
        message: 'Expected a valid container image reference with a repository name'
      });
    }
  }

  // 配置服务先解密已有凭据并合并补丁，终审始终校验实际生效的明文。
  if (agentSandbox.proxy.secret && agentSandbox.proxy.secret.length < 32) {
    ctx.addIssue({
      code: 'custom',
      path: ['agentSandbox', 'proxy', 'secret'],
      message: 'Agent Sandbox proxy secret must be at least 32 characters'
    });
  }
});
