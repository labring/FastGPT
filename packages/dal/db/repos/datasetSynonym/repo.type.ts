import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/**
 * DatasetSynonym 读路径归一化基准 Schema（严格使用 `EntityIdSchema` 与 `PersistedDateSchema`，
 * 并对历史可能缺失或为 `null` 的字段做宽出归一）。
 */
export const DatasetSynonymDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  datasetId: EntityIdSchema,
  fileName: optionalNullToUndefined(z.string()),
  size: optionalNullToUndefined(z.number().int().nonnegative()),
  uploadTime: optionalNullToUndefined(PersistedDateSchema),
  uploaderId: optionalNullToUndefined(EntityIdSchema),
  version: z.number().int().positive(),
  // 历史 .lean() 读取中缺失或 null 的 enabled 均按禁用跳过，禁止升级后静默激活存量词表；新建默认 true 见写契约。
  enabled: nullishToDefault(z.boolean(), false),
  emptyVersions: nullishToDefault(z.array(z.number().int().nonnegative()), () => []),
  schemaVersion: nullishToDefault(
    z.literal(DatasetSynonymSchemaVersion),
    DatasetSynonymSchemaVersion
  ),
  updateTime: PersistedDateSchema
});
export type DatasetSynonymDomainDTO = z.infer<typeof DatasetSynonymDomainReadSchema>;

/** 严格创建写契约：要求合法 24-hex 实体 ID 字符串并规范化为小写 hex。 */
export const CreateDatasetSynonymWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  fileName: z.string().min(1).optional(),
  size: z.number().int().nonnegative().optional(),
  uploadTime: PersistedDateSchema.optional(),
  uploaderId: EntityIdStringSchema.optional(),
  version: z.number().int().positive().default(1),
  enabled: z.boolean().default(true),
  emptyVersions: z.array(z.number().int().nonnegative()).default([]),
  schemaVersion: z.literal(DatasetSynonymSchemaVersion).default(DatasetSynonymSchemaVersion),
  updateTime: PersistedDateSchema.optional()
});
export type CreateDatasetSynonymWriteInput = z.input<typeof CreateDatasetSynonymWriteSchema>;

/** 严格激活/更新版本 CAS 写契约。 */
export const ActivateDatasetSynonymVersionWriteSchema = z.object({
  id: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  expectedVersion: z.number().int().positive(),
  version: z.number().int().positive(),
  fileName: z.string().min(1).optional(),
  size: z.number().int().nonnegative().optional(),
  uploadTime: PersistedDateSchema.optional(),
  uploaderId: EntityIdStringSchema.optional(),
  emptyVersions: z.array(z.number().int().nonnegative()).optional(),
  schemaVersion: z.literal(DatasetSynonymSchemaVersion).default(DatasetSynonymSchemaVersion),
  updateTime: PersistedDateSchema.optional()
});
export type ActivateDatasetSynonymVersionWriteInput = z.input<
  typeof ActivateDatasetSynonymVersionWriteSchema
>;

/** 严格禁用（删除词表）版本 CAS 写契约：原子清理旧文件元数据并将 `enabled` 置为 `false`。 */
export const DisableDatasetSynonymVersionWriteSchema = z.object({
  id: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  expectedVersion: z.number().int().positive(),
  version: z.number().int().positive(),
  emptyVersions: z.array(z.number().int().nonnegative()).optional(),
  schemaVersion: z.literal(DatasetSynonymSchemaVersion).default(DatasetSynonymSchemaVersion),
  updateTime: PersistedDateSchema.optional()
});
export type DisableDatasetSynonymVersionWriteInput = z.input<
  typeof DisableDatasetSynonymVersionWriteSchema
>;

export type DatasetSynonymDeleteScope = {
  teamId: string;
  datasetId?: string;
  datasetIds?: readonly string[];
};

export type DatasetSynonymRepository = {
  findById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<DatasetSynonymDomainDTO | null>;
  findByTeamAndDataset: (params: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<DatasetSynonymDomainDTO | null>;
  create: (params: {
    data: CreateDatasetSynonymWriteInput;
    tx?: DbSession;
  }) => Promise<DatasetSynonymDomainDTO>;
  activateVersion: (params: {
    data: ActivateDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }) => Promise<boolean>;
  disableVersion: (params: {
    data: DisableDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }) => Promise<boolean>;
  pullEmptyVersions: (params: {
    id: string;
    teamId: string;
    datasetId: string;
    expectedVersion: number;
    versions: readonly number[];
    tx?: DbSession;
  }) => Promise<boolean>;
  deleteByDatasets: (params: DatasetSynonymDeleteScope & { tx?: DbSession }) => Promise<number>;
};
