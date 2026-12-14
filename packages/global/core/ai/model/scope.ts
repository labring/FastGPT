import type z from 'zod';
import { strictEnum } from '../../../common/zod/enum';

/** 模型与 AI Proxy 渠道共同使用的资源作用域（权限与资源分桶隔离边界）。 */
export const ChannelTypeSchema = strictEnum(['system', 'team'], {
  reason:
    '模型与渠道读写鉴权及 system/team 资源分桶隔离边界，拒绝非法作用域并由 parseApiInput 返回 400'
});
export type ChannelType = z.infer<typeof ChannelTypeSchema>;
