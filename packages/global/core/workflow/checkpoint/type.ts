import z from 'zod';
import { NodeOutputItemSchema } from '../runtime/type';

/** 仅序列化活跃轮次。边以稳定键标识，避免画布连线重排改变断点含义。 */
export const ScheduleCursorSchema = z.object({
  graph: z.string(),
  entries: z.array(z.string()),
  frames: z.array(
    z.object({
      path: z.array(z.string()),
      round: z.number().int().positive(),
      done: z.array(z.string()),
      /** 只交给下轮激活回边的直接消费者，不能作为本轮产出发布。 */
      feedbackOutputs: z.array(NodeOutputItemSchema).optional(),
      signals: z.array(z.tuple([z.string(), z.enum(['active', 'skipped', 'failed'])]))
    })
  )
});
export type ScheduleCursor = z.infer<typeof ScheduleCursorSchema>;

export const DebugCheckpointSchema = z.object({ schedule: ScheduleCursorSchema });
export type DebugCheckpoint = z.infer<typeof DebugCheckpointSchema>;
