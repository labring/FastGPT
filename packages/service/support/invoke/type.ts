import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import z from 'zod';
import { UploadFileByBodySchema } from '../../common/s3/contracts/type';
import { PluginPermissionListSchema } from '@fastgpt/global/sdk/fastgpt-plugin';

export const InvokeSessionSchema = z.object({
  appId: z.string().nonempty(),
  chatId: ChatIdSchema.nonempty(),
  uId: z.string().nonempty(),
  teamId: z.string().nonempty(),
  tmbId: z.string().nonempty(),
  /** Current chat usage record; injected for backend-side plugin usage push. */
  usageId: z.string().optional(),
  // 仅供服务端签发的反向调用使用，不能从工具请求体读取。
  evaluation: z
    .object({
      usageId: EntityIdStringSchema,
      id: EntityIdStringSchema,
      claimToken: z.string().min(1),
      leaseMs: z.number().int().positive()
    })
    .optional(),
  toolId: z.string().optional(),
  isRoot: z.boolean().optional(),
  /** True when the workflow was triggered by an authenticated team member. */
  hasVerifiedMember: z.boolean().optional(),
  /** True when the workflow was triggered by an unauthenticated/anonymous share visitor. */
  isAnonymousVisitor: z.boolean().optional(),
  /** Model IDs pre-authorized by the active workflow's published resource snapshot. */
  authorizedModelIds: z.array(z.string()).optional(),
  /** Dataset IDs pre-authorized by the active workflow's published resource snapshot. */
  authorizedDatasetIds: z.array(z.string().min(1)).optional(),
  /**
   * Scoped auto-rerank authorization bound strictly to statically authorized multi-dataset groups
   * of the current tool invocation; never expands general `authorizedModelIds` or `model:invoke`.
   */
  autoRerankAuthorization: z
    .object({
      modelId: z.string().min(1),
      datasetGroups: z.array(z.array(z.string().min(1)).min(2)).min(1)
    })
    .optional(),
  permissions: PluginPermissionListSchema.default([])
});

export type InvokeSessionType = z.infer<typeof InvokeSessionSchema>;

export const InvokeFileUploadSchema = z.object({
  filename: UploadFileByBodySchema.shape.filename,
  body: UploadFileByBodySchema.shape.body,
  contentType: UploadFileByBodySchema.shape.contentType
});

export type InvokeFileUploadType = z.infer<typeof InvokeFileUploadSchema>;
