import { createHmac, timingSafeEqual } from 'node:crypto';
import z from 'zod';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { serviceEnv } from '../../../../env';

/** 工作流工具和代码工具共用计费项，空名称只在计费时替换。 */
export const toolCharge = (toolId: string, name: string) => ({
  itemType: UsageItemTypeEnum.toolCall as const,
  toolId,
  moduleName: name || chargeLabels.toolCall
});

export const PendingUsageSchema = z
  .object({
    summaryId: EntityIdStringSchema,
    signature: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .optional()
  .catch(undefined);

type ParentCall =
  | { kind: 'app' | 'tool'; targetId: string }
  | { kind: 'loop' | 'legacyLoop'; nodeId: string; iteration: number };

/** 画布调试断点经客户端往返。只有原订单、作用域和父级调用能复用已签发的汇总行。 */
export const workflowSummary = ({
  usageId,
  scopePath,
  call,
  pending
}: {
  usageId?: string;
  scopePath?: string;
  call: ParentCall;
  pending?: z.infer<typeof PendingUsageSchema>;
}) => {
  const sign = (id: string) =>
    createHmac('sha256', serviceEnv.INVOKE_TOKEN_SECRET)
      .update(JSON.stringify(['workflow-usage', usageId, scopePath, call, id]))
      .digest('hex');
  const canResume =
    usageId &&
    scopePath &&
    pending &&
    pending.signature.length === 64 &&
    timingSafeEqual(Buffer.from(pending.signature), Buffer.from(sign(pending.summaryId)));
  const summaryId = canResume ? pending.summaryId : createEntityId();
  return {
    summaryId,
    // 仅在暂停时签发。缺失或无效的断点从新行开始，不丢弃本次增量。
    checkpoint: () =>
      usageId && scopePath ? { pendingUsage: { summaryId, signature: sign(summaryId) } } : {}
  };
};
