import type z from 'zod';
import { strictEnum } from '../../../common/zod/enum';

/** 模型与 AI Proxy 渠道共同使用的资源作用域。 */
export const ChannelTypeSchema = strictEnum(['system', 'team'], {
  reason: '模型与渠道权限作用域标识，不可静默降级'
});
export type ChannelType = z.infer<typeof ChannelTypeSchema>;
