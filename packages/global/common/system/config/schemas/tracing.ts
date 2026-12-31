import z from 'zod';

/**
 * 链路追踪（Langfuse）配置域。
 *
 * 三项均可为空：为空表示"回落到部署侧 LANGFUSE_* 环境变量"，与历史行为一致。
 * secretKey 是密钥字段，在 registry 中以 secret 标记，落库前加密、回传时脱敏。
 */
export const TracingConfigSchema = z.strictObject({
  langfuse: z
    .strictObject({
      secretKey: z.string().default(''),
      publicKey: z.string().default(''),
      baseUrl: z.string().default('')
    })
    .prefault({})
});

export const TracingConfigBaseSchema = TracingConfigSchema;

/**
 * Secret Key 与 Public Key 成对存在才能建立 Langfuse 连接；
 * 只配其一属于无效配置，应回落到部署侧环境变量而不是半开状态。
 */
export const hasCompleteLangfuseCredentials = (
  tracing?: {
    langfuse?: { secretKey?: string; publicKey?: string };
  } | null
): boolean => {
  const secretKey = tracing?.langfuse?.secretKey?.trim() ?? '';
  const publicKey = tracing?.langfuse?.publicKey?.trim() ?? '';
  return secretKey.length > 0 && publicKey.length > 0;
};
