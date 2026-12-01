import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { AppLogKeysSchema } from '@fastgpt/global/core/app/logs/type';
import type { DbSession } from '../../types';

/**
 * AppLogKeys 读路径归一化基准 Schema。
 *
 * 历史存量记录可能包含已下线的未知 `key`、非布尔 `enable` 或缺失/`null` 的 `logKeys`
 * （旧表定义默认补 `[]`），读取边界仅保证容器为数组并将 `null`/`undefined` 归一为 `[]`，
 * 元素级兼容过滤与默认列补齐交由 `@fastgpt/global/core/app/logs/utils` 的 `normalizeAppLogKeys` 处理，
 * 避免单条历史记录阻断读取或触发 `DbRecordCorruptedError`。
 */
export const AppLogKeysRecordReadSchema = z.object({
  teamId: EntityIdSchema,
  appId: EntityIdSchema,
  logKeys: z
    .array(z.unknown())
    .nullish()
    .transform((value) => value ?? [])
});
export type AppLogKeysRecordDTO = z.infer<typeof AppLogKeysRecordReadSchema>;

/** 严格写契约：要求合法 24-hex 实体 ID 字符串并规范化为小写 hex，且 `logKeys` 元素满足 `AppLogKeysSchema`。 */
export const UpsertAppLogKeysWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  logKeys: z.array(AppLogKeysSchema)
});
export type UpsertAppLogKeysWriteInput = z.input<typeof UpsertAppLogKeysWriteSchema>;

export type AppLogKeysRepository = {
  findByTeamAndApp: (params: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AppLogKeysRecordDTO | null>;
  upsert: (params: { data: UpsertAppLogKeysWriteInput; tx?: DbSession }) => Promise<void>;
  deleteByTeamAndApp: (params: {
    teamId: string;
    appId: string;
    tx?: DbSession;
  }) => Promise<number>;
};
