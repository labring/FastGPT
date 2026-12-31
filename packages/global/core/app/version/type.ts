import { AppResourcesSchema, AppChatConfigTypeSchema } from '../type';
import { ScheduledTaskClientItemSchema } from '../scheduledTask/type';
import { StoreNodeItemTypeSchema } from '../../workflow/type/node';
import { StoreEdgeItemTypeSchema } from '../../workflow/type/edge';
import { WorkflowReferenceSnapshotsSchema } from '../../workflow/type/io';
import { SourceMemberSchema } from '../../../support/user/type';
import z from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';

export const AppVersionSchema = z.object({
  _id: ObjectIdSchema,
  tmbId: ObjectIdSchema,
  appId: ObjectIdSchema,
  time: z.coerce.date(),
  nodes: z.array(StoreNodeItemTypeSchema),
  edges: z.array(StoreEdgeItemTypeSchema),
  chatConfig: AppChatConfigTypeSchema,
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional(),
  /** 该版本记录的定时任务（编辑器切版本时灌入工作副本）。 */
  scheduledTasks: z.array(ScheduledTaskClientItemSchema).optional(),
  isPublish: z.boolean().optional(),
  isAutoSave: z.boolean().optional(),
  versionName: z.string(),
  resources: AppResourcesSchema.optional()
});
export type AppVersionSchemaType = z.infer<typeof AppVersionSchema>;

export const VersionListItemSchema = z.object({
  _id: ObjectIdSchema,
  appId: ObjectIdSchema,
  versionName: z.string(),
  time: z.coerce.date(),
  isPublish: z.boolean().optional(),
  tmbId: ObjectIdSchema,
  sourceMember: SourceMemberSchema
});
export type VersionListItemType = z.infer<typeof VersionListItemSchema>;
