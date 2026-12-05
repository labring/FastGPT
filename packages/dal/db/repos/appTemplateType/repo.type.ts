import { z } from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { TemplateTypeSchema } from '@fastgpt/global/core/app/type';
import type { DbSession } from '../../types';
import { nullishToDefault } from '../../parse';

/** 模板分类分批游标读取的默认及最大单批大小。 */
export const MAX_APP_TEMPLATE_TYPE_LIST_LIMIT = 500;

export const AppTemplateTypeReadSchema = z.object({
  _id: EntityIdSchema,
  typeId: z.string(),
  typeName: z.string(),
  typeOrder: nullishToDefault(z.number(), 0)
});

export type AppTemplateTypeRecord = z.output<typeof AppTemplateTypeReadSchema>;

export const UpsertAppTemplateTypeWriteSchema = TemplateTypeSchema.pick({
  typeId: true,
  typeName: true
}).extend({
  typeOrder: z.number().optional()
});

export const UpdateAppTemplateTypeOrdersWriteSchema = z.object({
  types: z.array(
    TemplateTypeSchema.pick({
      typeId: true
    }).extend({
      typeOrder: z.number()
    })
  )
});

export type UpsertAppTemplateTypeInput = z.input<typeof UpsertAppTemplateTypeWriteSchema> & {
  tx?: DbSession;
};

export type UpdateAppTemplateTypeOrdersInput = z.input<
  typeof UpdateAppTemplateTypeOrdersWriteSchema
> & {
  tx?: DbSession;
};

export type AppTemplateTypeRepository = {
  /**
   * 按 `typeOrder` 升序、`_id` 升序分批游标读取全部模板分类列表（单批上限 `MAX_APP_TEMPLATE_TYPE_LIST_LIMIT`）。
   */
  list(input?: {
    batchSize?: number;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<AppTemplateTypeRecord[]>;

  /** 按 `typeId` 精确查询单个模板分类，不存在返回 `null`。 */
  findByTypeId(input: {
    typeId: string;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<AppTemplateTypeRecord | null>;

  /**
   * 按 `typeId` 幂等写入或更新模板分类。
   * 仅当显式传入 `typeOrder` 时更新排序值；新建且未传 `typeOrder` 时初始化为 `0`。
   */
  upsert(input: UpsertAppTemplateTypeInput): Promise<AppTemplateTypeRecord>;

  /** 批量更新模板分类的 `typeOrder`。 */
  updateOrders(input: UpdateAppTemplateTypeOrdersInput): Promise<void>;

  /** 按 `typeId` 删除单条模板分类记录，返回删除条数。 */
  deleteByTypeId(input: { typeId: string; tx?: DbSession }): Promise<number>;
};
