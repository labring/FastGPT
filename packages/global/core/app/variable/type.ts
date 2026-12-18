import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { VariableInputEnum } from '../../workflow/constants';
import { InputComponentPropsTypeSchema } from '../../workflow/type/io';
import { AppFileSelectConfigTypeSchema } from '../type/config.schema';

/**
 * 应用变量定义放在独立叶子模块中，避免变量校验工具反向依赖聚合的应用类型，
 * 从而与工作流节点和 HTTP 工具 schema 形成循环初始化。
 */
export const VariableItemTypeSchema = AppFileSelectConfigTypeSchema.extend(
  InputComponentPropsTypeSchema.shape
).extend({
  type: strictEnum(VariableInputEnum, {
    reason:
      '变量输入组件类型决定表单控件、敏感字段脱敏（password）与内部变量权限隔离（internal/custom），写路径严禁非法值静默降级'
  }).meta({
    description: '变量输入组件类型'
  }),
  description: z.string().meta({
    description: '变量用途说明'
  })
});
export type VariableItemType = z.infer<typeof VariableItemTypeSchema>;
