import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

export const DEFAULT_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT = 20;
export const MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT = 100;

/**
 * DatasetSynonymMapping 读路径归一化基准 Schema（严格使用 `EntityIdSchema` 与 `PersistedDateSchema`，
 * 并对历史可能缺失或为 `null` 的数组字段做宽出归一）。
 */
export const DatasetSynonymMappingDomainReadSchema = z.object({
  _id: EntityIdSchema,
  logicalMappingId: EntityIdSchema,
  teamId: EntityIdSchema,
  datasetId: EntityIdSchema,
  synonymFileId: EntityIdSchema,
  fileVersion: z.number().int().positive(),
  standardizedTerm: z.string(),
  normalizedStandardizedTerm: z.string(),
  synonymTerms: nullishToDefault(z.array(z.string()), () => []),
  normalizedSynonymTerms: nullishToDefault(z.array(z.string()), () => []),
  allTerms: z.string(),
  fingerprint: z.string(),
  createTime: PersistedDateSchema,
  updateTime: PersistedDateSchema
});
export type DatasetSynonymMappingDomainDTO = z.infer<typeof DatasetSynonymMappingDomainReadSchema>;

/** 严格创建写契约：要求合法 24-hex 实体 ID 字符串并规范化为小写 hex。 */
export const CreateDatasetSynonymMappingWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  logicalMappingId: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  synonymFileId: EntityIdStringSchema,
  fileVersion: z.number().int().positive(),
  standardizedTerm: z.string().min(1),
  normalizedStandardizedTerm: z.string().min(1),
  synonymTerms: z.array(z.string()),
  normalizedSynonymTerms: z.array(z.string()),
  allTerms: z.string().min(1),
  fingerprint: z.string().min(1),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional()
});
export type CreateDatasetSynonymMappingWriteInput = z.input<
  typeof CreateDatasetSynonymMappingWriteSchema
>;

export type DatasetSynonymMappingDeleteScope = {
  teamId: string;
  datasetId?: string;
  datasetIds?: readonly string[];
};

export type DatasetSynonymMappingRepository = {
  /** 固定团队、知识库和版本，按规范化术语升序每页 250 条，空页返回空列表，非法 ID 抛错。 */
  findExportPage?: (params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    cursor?: string;
    tx?: DbSession;
  }) => Promise<{
    items: Pick<DatasetSynonymMappingDomainDTO, 'standardizedTerm' | 'synonymTerms'>[];
    nextCursor?: string;
  }>;
  listByVersion: (params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<DatasetSynonymMappingDomainDTO[]>;
  searchPage: (params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    search?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ total: number; list: DatasetSynonymMappingDomainDTO[] }>;
  count: (params: {
    teamId: string;
    datasetId: string;
    fileVersion?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<number>;
  createMany: (params: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }) => Promise<number>;
  deleteBelowVersion: (params: {
    teamId: string;
    datasetId: string;
    beforeVersion: number;
    tx?: DbSession;
  }) => Promise<number>;
  deleteByDatasets: (
    params: DatasetSynonymMappingDeleteScope & { tx?: DbSession }
  ) => Promise<number>;
};
