import { createEnv } from '@t3-oss/env-core';
import z from 'zod';
import { isPhaseProductionBuild } from '@fastgpt/global/common/system/constants';
import { BoolSchema, IntSchema, NumSchema, UrlSchema } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { StorageVendorSchema } from '@fastgpt/global/common/system/config/schemas/storage';
import { LogLevelSchema, StorageCosProtocolSchema } from '@fastgpt/global/common/system/env';
import { getRuntimeEnv, validateS3Env, validateAgentUsersEnv, validateDbEnv } from './env.util';

const OptionalTrimmedStringSchema = z
  .string()
  .transform((value) => {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  .optional();

/** 严格正整数环境变量校验（拒绝 0、负数、小数、科学计数法与非法字符，避免配置误写静默降级）。 */
const StrictPositiveIntEnvSchema = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return value;
}, z.number().int().min(1));

export const serviceEnv = createEnv({
  skipValidation: isPhaseProductionBuild,
  server: {
    // ==================== 基础配置 ====================
    AUXILIARY_GENERATION_SHOW_RUN_DETAIL: BoolSchema.default(false).meta({
      description: '是否展示 Skill、Agent 和工作流辅助生成的运行详情入口，默认不展示'
    }),
    DB_MAX_LINK: NumSchema.int()
      .default(10)
      .transform((value) => Math.min(1000, Math.max(10, value))),

    RETRIEVAL_RESULTS_LIMIT: IntSchema.min(0).default(0).meta({
      description: '知识库检索启用重排时，日志详情记录的重排前召回候选集上限，0 表示不记录'
    }),

    DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED: BoolSchema.default(false).meta({
      description:
        '新建团队时是否为默认全员组授予应用、Skill、知识库和 API Key 创建权限，不影响已有团队'
    }),

    // ==================== 管理端展示控制 ====================
    ENABLE_SAAS_ADMIN_CONFIG: BoolSchema.default(false).meta({
      description: '是否在管理端展示 SaaS 专用配置项，默认为 false（私有化部署隐藏）'
    }),
    ENABLE_SANGFOR_ADMIN_CONFIG: BoolSchema.default(false).meta({
      description: '是否在管理端展示深信服专用配置项，默认为 false（默认隐藏）'
    }),

    // ==================== 密钥 ====================
    ROOT_KEY: z
      .string()
      .min(6, 'ROOT_KEY must be at least 6 characters')
      .default('fastgpt_root_key'),
    FILE_TOKEN_KEY: z.string().min(6, 'FILE_TOKEN_KEY must be at least 6 characters'),
    AES256_SECRET_KEY: z.string().min(6, 'AES256_SECRET_KEY must be at least 6 characters'),

    // Invoke 反向调用相关。该密钥用于签发/校验插件反向调用 JWT，必须显式配置，避免未配置时落到公开默认值。
    INVOKE_TOKEN_SECRET: z.string().min(32, 'INVOKE_TOKEN_SECRET must be at least 32 characters'),

    // ==================== 服务地址与集成 ====================

    PRO_URL: UrlSchema.optional(),
    PRO_TOKEN: z.string().min(32, 'PRO_TOKEN must be at least 32 characters').optional(),

    // 子服务客户端地址与凭据：这些属于部署拓扑/进程间认证，由环境变量提供。
    PLUGIN_BASE_URL: UrlSchema.default('http://localhost:3004').meta({
      description: 'FastGPT Plugin 服务地址'
    }),
    PLUGIN_TOKEN: z.string().default('token').meta({
      description: 'FastGPT Plugin 服务访问 Token，需与插件服务 AUTH_TOKEN 一致'
    }),
    MARKETPLACE_URL: UrlSchema.default('https://v3.marketplace.fastgpt.cn').meta({
      description: '插件与模板市场服务地址；通常无需填写，默认值随 FastGPT 代码更新'
    }),
    FEISHU_BASE_URL: UrlSchema.default('https://open.feishu.cn').meta({
      description: '飞书开放平台基础地址，私有化部署可覆盖，默认使用官方地址'
    }),
    DINGTALK_BASE_URL: UrlSchema.default('https://api.dingtalk.com').meta({
      description: '钉钉 API 基础地址，默认使用官方地址'
    }),
    DINGTALK_OAPI_BASE_URL: UrlSchema.default('https://oapi.dingtalk.com').meta({
      description: '钉钉 OAPI 基础地址，默认使用官方地址'
    }),
    YUQUE_DATASET_BASE_URL: UrlSchema.default('https://www.yuque.com').meta({
      description: '语雀数据源基础地址，默认使用官方地址'
    }),
    AIPROXY_API_ENDPOINT: UrlSchema.optional().meta({
      description: 'AI Proxy 服务地址'
    }),
    AIPROXY_API_TOKEN: z.string().trim().optional().meta({
      description: 'AI Proxy 访问 Token；启用 AI Proxy 时必填'
    }),
    AGENT_USERS: z.string().optional(),
    DEFAULT_AGENT_PSW: z.string().optional(),

    // 官网访客归因 CRM；未配置地址时不进行身份上报
    CRM_API_URL: UrlSchema.optional(),
    CRM_API_KEY: z.string().optional(),

    // Agent sandbox
    AGENT_SANDBOX_SHOW_FREE_TIP: BoolSchema.default(false).meta({
      description: '是否展示虚拟机“限时免费”标签；默认为 false，为空或未配置时不展示'
    }),

    // ==================== 智能分块 ====================
    // 配置后，导入文档(文本/PDF/网页)当 chunkSettingMode=intelligent(智能分块) 时，把「文本→chunk」委托给 sangfor 服务。
    // 未配置时智能分块不可用,已启用智能分块的集合导入会显式报错,不影响平台其他分块功能。
    SANGFOR_CHUNK_URL: UrlSchema.optional().meta({
      description: 'sangfor 智能分块服务地址'
    }),
    SANGFOR_CHUNK_KEY: z.string().optional().meta({
      description: 'sangfor 智能分块服务密钥(Bearer Token)'
    }),
    SANGFOR_CHUNK_TIMEOUT_MINUTES: IntSchema.min(1).default(60).meta({
      description: 'sangfor 智能分块服务超时时间(分钟)'
    }),

    // ==================== 数据库与缓存 ====================
    // Redisg
    REDIS_URL: z.string().default('redis://default:mypassword@localhost:6379'),
    STREAM_REDIS_URL: OptionalTrimmedStringSchema.meta({
      description:
        '可选独立流式通道 Redis 连接串，专供工作流实时流传输（Stream/PubSub）；未配置或与 REDIS_URL 相同时自动复用默认 Redis'
    }),
    STREAM_REDIS_UNBOUNDED_MAX_BYTES: IntSchema.min(0).optional().meta({
      description:
        '当流式 Redis 未配置 maxmemory（返回 0）时的绝对内存字节拒新阈值；设为 0 可关闭无上限 Redis 的固定字节拦截，未配置时独立流式 Redis 默认 1GiB、共享 Redis 默认 4GiB'
    }),

    // 主业务数据库方言及连接配置（与下方 VectorDB 严格物理隔离）
    DB_DIALECT: strictEnum(['mongo', 'oceanbase'], {
      reason: '启动期主业务数据库方言环境变量强校验，严禁静默降级错误方言'
    })
      .default('mongo')
      .meta({
        description: '主业务数据库方言：mongo（默认）或 oceanbase'
      }),

    // Mongo
    MONGODB_URI: z
      .string()
      .default(
        'mongodb://myusername:mypassword@localhost:27017/fastgpt?authSource=admin&directConnection=true'
      ),
    MONGODB_LOG_URI: z.string().optional(),
    MONGO_DEPRECATE_INDEX: BoolSchema.default(true).meta({
      description: '是否在 Mongo 索引清理迁移任务中执行废弃索引删除（默认开启）'
    }),

    // OceanBase 主业务库（严禁回退复用向量库 OCEANBASE_URL / SEEKDB_URL）
    OCEANBASE_DB_URI: OptionalTrimmedStringSchema.meta({
      description: 'OceanBase 主业务库连接串（DB_DIALECT=oceanbase 时必填）'
    }),
    OCEANBASE_LOG_DB_URI: OptionalTrimmedStringSchema.meta({
      description: 'OceanBase 独立日志库连接串（可选，未配置或与主库同串时进入 shared 模式）'
    }),
    OCEANBASE_DB_READ_URI: OptionalTrimmedStringSchema.meta({
      description: 'OceanBase 主业务只读副本连接串（可选，仅非事务只读查询生效）'
    }),

    // VectorDB
    SEARCH_MONGO_URL: z.string().optional().meta({
      description:
        '独立 MongoDB 8.3+ 检索库连接参数（需 mongot），默认库名 fastgpt_search；仅适用于新建存储（不含存量迁移），配置后优先启用且不复用业务主库连接',
      example: 'mongodb://localhost:27017/fastgpt_search'
    }),
    VECTOR_VQ_LEVEL: IntSchema.default(32).meta({
      description: '向量量化等级'
    }),
    PG_URL: z.string().optional().meta({ description: 'PG 向量库连接参数' }),
    OCEANBASE_URL: z.string().optional().meta({ description: 'OceanBase 向量库连接参数' }),
    SEEKDB_URL: z.string().optional().meta({ description: 'SeekDB 向量库连接参数' }),
    MILVUS_ADDRESS: z.string().optional().meta({ description: 'Milvus 向量库连接参数' }),
    MILVUS_TOKEN: z.string().optional().meta({ description: 'Milvus 向量库Token' }),
    // ==================== 全文检索 ====================
    MILVUS_LANGUAGE_IDENTIFIER: strictEnum(['lingua', 'whatlang'], {
      reason: '启动期 Milvus 语言识别引擎环境变量强校验，非法配置必须快速失败'
    })
      .default('lingua')
      .meta({
        description: 'Milvus 语言识别引擎(BM25 analyzer): lingua(默认) | whatlang'
      }),
    OPENGAUSS_URL: z.string().optional().meta({ description: 'openGauss 向量库连接参数' }),

    // 对象存储
    STORAGE_VENDOR: StorageVendorSchema.default('minio'),
    STORAGE_PUBLIC_BUCKET: z.string().default('fastgpt-public'),
    STORAGE_PRIVATE_BUCKET: z.string().default('fastgpt-private'),
    STORAGE_REGION: z.string().default('us-east-1'),
    STORAGE_R2_PUBLIC_ENDPOINT: UrlSchema.optional(),

    STORAGE_S3_ENDPOINT: UrlSchema.default('http://localhost:9000'),
    STORAGE_PUBLIC_ACCESS_EXTRA_SUB_PATH: z.string().optional(),
    STORAGE_ACCESS_KEY_ID: z.string().default('minioadmin'),
    STORAGE_SECRET_ACCESS_KEY: z.string().default('minioadmin'),
    STORAGE_S3_FORCE_PATH_STYLE: BoolSchema.default(false),
    STORAGE_S3_MAX_RETRIES: IntSchema.default(3),
    STORAGE_COS_PROTOCOL: StorageCosProtocolSchema.default('https:'),
    STORAGE_COS_USE_ACCELERATE: BoolSchema.default(false),
    STORAGE_COS_CNAME_DOMAIN: z.string().optional(),
    STORAGE_COS_PROXY: z.string().optional(),
    STORAGE_OSS_ENDPOINT: UrlSchema.optional(),
    STORAGE_OSS_CNAME: BoolSchema.default(false),
    STORAGE_OSS_INTERNAL: BoolSchema.default(false),
    STORAGE_OSS_SECURE: BoolSchema.default(false),

    //  ==================== 日志配置 ====================
    LOG_ENABLE_CONSOLE: BoolSchema.default(true),
    LOG_CONSOLE_LEVEL: LogLevelSchema.default('debug'),
    LOG_ENABLE_OTEL: BoolSchema.default(false),
    LOG_OTEL_LEVEL: LogLevelSchema.default('info'),
    LOG_OTEL_SERVICE_NAME: z.string().default('fastgpt-client'),
    LOG_OTEL_URL: UrlSchema.optional(),
    // 指标
    METRICS_ENABLE_OTEL: BoolSchema.default(false),
    METRICS_EXPORT_INTERVAL: NumSchema.int().positive().default(30000),
    METRICS_OTEL_SERVICE_NAME: z.string().default('fastgpt-client'),
    METRICS_OTEL_URL: UrlSchema.optional(),
    // 追踪
    TRACING_ENABLE_OTEL: BoolSchema.default(false),
    TRACING_OTEL_SERVICE_NAME: z.string().default('fastgpt-client'),
    TRACING_OTEL_URL: UrlSchema.optional(),
    TRACING_OTEL_SAMPLE_RATIO: NumSchema.min(0).max(1).optional(),

    // App 与 Pro 各自直接读取本进程 ENV，不写入数据库 scope。
    LANGFUSE_SECRET_KEY: z.string().optional(),
    LANGFUSE_PUBLIC_KEY: z.string().optional(),
    LANGFUSE_BASE_URL: UrlSchema.optional(),

    // ==================== 域名与前端 ====================
    FILE_DOWNLOAD_PUBLIC_URL_PREFIX: UrlSchema.optional().meta({
      description:
        '下载短链公开 URL 前缀。配置后下载链接生成为 {prefix}/{signedAlias}，通常由 nginx rewrite 到 FastGPT /api/system/file/d/{signedAlias}；仅影响下载，不影响上传'
    }),
    NEXT_PUBLIC_BASE_URL: z.string().default(''),

    //==================== 安全配置 ====================
    TRUSTED_PROXY_ENABLE: BoolSchema.default(false).meta({
      description:
        '是否启用可信反向代理客户端 IP 校验；关闭时兼容旧逻辑，直接信任 X-Forwarded-For/X-Real-IP'
    }),
    TRUSTED_PROXY_IPS: z.string().optional().meta({
      description:
        '可信反向代理 IP/CIDR 列表，逗号或空白分隔。仅 TRUSTED_PROXY_ENABLE=true 时生效；仅显式可信代理传入的 X-Forwarded-For/X-Real-IP 会用于客户端 IP 解析'
    }),

    //==================== Beta features ====================
    DATASET_SYNONYM_ENABLED: BoolSchema.default(false).meta({
      description: '是否启用知识库同义词能力；关闭时不读取同义词配置或执行查询扩展'
    }),
    DISABLE_APIDATASET_SUPER_ADMIN: BoolSchema.default(false).meta({
      description:
        '是否要求 root / 团队 owner 在 API 文件库（配置了 apiDatasetServer 的知识库）管理侧遵守文件 ACL；不影响普通知识库与检索'
    }),

    // ==================== 并发控制与限制 ====================
    SYSTEM_MIGRATION_BATCH_SIZE: IntSchema.min(50).max(1000).default(100).meta({
      description: '系统迁移任务每批处理的记录数'
    }),
    SYSTEM_MIGRATION_DELAY_SECONDS: IntSchema.min(0).default(0).meta({
      description: '配置了 delay 的系统迁移任务延迟执行时间（秒），默认 0 为不延迟'
    }),

    SHOW_OUTLINK_BRAND: BoolSchema.default(false).meta({
      description:
        '是否展示免登录品牌标识；App 配置 PRO_URL 即按此 ENV 控制，默认 false，与 License 激活无关；开源版忽略该变量并固定开启'
    }),
    CHAT_LOG_URL: UrlSchema.optional().meta({
      description: '聊天日志推送地址'
    }),
    CHAT_LOG_INTERVAL: IntSchema.optional().meta({
      description: '聊天日志推送延迟时间（毫秒）'
    }),
    CHAT_LOG_SOURCE_ID_PREFIX: z.string().default('fastgpt-'),
    CHAT_RESPONSE_OFFLOAD_THRESHOLD_BYTES: StrictPositiveIntEnvSchema.default(65536).meta({
      description: '节点响应大字段与子 Agent 轨迹写时直卸 S3 的字节阈值，默认 65536 (64 KiB)'
    })
  },
  emptyStringAsUndefined: true,
  runtimeEnv: getRuntimeEnv(),
  onValidationError(issues) {
    const paths = issues.map((issue) => issue.path).join(', ');
    throw new Error(`Invalid environment variables. Please check: ${paths}\n`);
  }
});

/* ===== Bootstrap validation ===== */
if (!isPhaseProductionBuild) {
  validateAgentUsersEnv(serviceEnv);
  validateS3Env(serviceEnv);
  validateDbEnv(serviceEnv);
  if (serviceEnv.PRO_URL && !serviceEnv.PRO_TOKEN) {
    throw new Error(
      'Invalid environment configuration: PRO_TOKEN is required when PRO_URL is configured.'
    );
  }
}
