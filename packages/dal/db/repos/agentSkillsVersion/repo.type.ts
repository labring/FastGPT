import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { RuntimeSkillMetadataSchema } from '@fastgpt/global/core/ai/skill/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** Skill 版本分页查询默认每页条数。 */
export const DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT = 20;
/** Skill 版本分页查询单页最大条数上限（与通用分页上限保持一致）。 */
export const MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT = 500;

/** 子 Skill 运行时元数据读路径归一化 Schema（兼容历史缺省/null description）。 */
export const AgentSkillsVersionRuntimeSkillReadSchema = RuntimeSkillMetadataSchema.extend({
  description: nullishToDefault(z.string(), '')
});

/** Skill 导入来源元信息读路径契约（宽容兼容缺省或 null 字段）。 */
export const AgentSkillsVersionImportSourceReadSchema = z.object({
  originalFilename: optionalNullToUndefined(z.string()),
  importedAt: optionalNullToUndefined(PersistedDateSchema)
});
export type AgentSkillsVersionImportSourceDTO = z.infer<
  typeof AgentSkillsVersionImportSourceReadSchema
>;

/**
 * AgentSkillsVersion 读路径归一化基准 Schema。
 *
 * 历史记录若缺省或存为 `null` 的 `versionName` / `runtimeSkills` / `importSource`，
 * 在读取边界统一归一，避免单条存量记录阻塞版本查询或部署流程。
 */
export const AgentSkillsVersionReadSchema = z.object({
  _id: EntityIdSchema,
  skillId: EntityIdSchema,
  tmbId: EntityIdSchema,
  versionName: nullishToDefault(z.string(), ''),
  storageKey: z.string(),
  runtimeSkills: nullishToDefault(z.array(AgentSkillsVersionRuntimeSkillReadSchema), () => []),
  importSource: optionalNullToUndefined(AgentSkillsVersionImportSourceReadSchema),
  createdAt: PersistedDateSchema
});
export type AgentSkillsVersionDTO = z.infer<typeof AgentSkillsVersionReadSchema>;

/** 版本列表接口窄 DTO（不拉取 `storageKey` / `importSource` / `runtimeSkills`）。 */
export const AgentSkillsVersionListItemReadSchema = AgentSkillsVersionReadSchema.pick({
  _id: true,
  skillId: true,
  tmbId: true,
  versionName: true,
  createdAt: true
});
export type AgentSkillsVersionListItemDTO = z.infer<typeof AgentSkillsVersionListItemReadSchema>;

/** 沙盒运行时注入所需的极窄存储定位 DTO。 */
export const AgentSkillsVersionStorageReadSchema = AgentSkillsVersionReadSchema.pick({
  _id: true,
  skillId: true,
  storageKey: true
});
export type AgentSkillsVersionStorageDTO = z.infer<typeof AgentSkillsVersionStorageReadSchema>;

/** Skill 导入来源元信息严格写契约。 */
export const AgentSkillsVersionImportSourceWriteSchema = z.object({
  originalFilename: z.string().min(1),
  importedAt: PersistedDateSchema
});
export type AgentSkillsVersionImportSourceWriteInput = z.input<
  typeof AgentSkillsVersionImportSourceWriteSchema
>;

/** 创建 Skill 版本记录的严格写契约（强制规范化 24-hex 小写实体 ID）。 */
export const CreateAgentSkillsVersionWriteSchema = z.object({
  id: EntityIdStringSchema.optional(),
  skillId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  versionName: z.string().optional(),
  storageKey: z.string().min(1),
  runtimeSkills: z.array(RuntimeSkillMetadataSchema).optional(),
  importSource: AgentSkillsVersionImportSourceWriteSchema.optional(),
  createdAt: PersistedDateSchema.optional()
});
export type CreateAgentSkillsVersionWriteInput = z.input<
  typeof CreateAgentSkillsVersionWriteSchema
>;

/** 更新 Skill 版本名称严格写契约（允许空字符串与显式名称）。 */
export const AgentSkillsVersionNameWriteSchema = z.string();

export type AgentSkillsVersionRepository = {
  create: (params: {
    data: CreateAgentSkillsVersionWriteInput;
    tx?: DbSession;
  }) => Promise<AgentSkillsVersionDTO>;
  findByIdAndSkillId: (params: {
    id: string;
    skillId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AgentSkillsVersionDTO | null>;
  findStorageByIds: (params: {
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AgentSkillsVersionStorageDTO[]>;
  findPageBySkillId: (params: {
    skillId: string;
    currentVersionId?: string;
    isCurrent?: boolean;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<{ total: number; list: AgentSkillsVersionListItemDTO[] }>;
  listBySkillId: (params: {
    skillId: string;
    sort?: 'asc' | 'desc';
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AgentSkillsVersionDTO[]>;
  updateVersionNameByIdAndSkillId: (params: {
    id: string;
    skillId: string;
    versionName: string;
    tx?: DbSession;
  }) => Promise<boolean>;
  deleteBySkillIds: (params: { skillIds: readonly string[]; tx?: DbSession }) => Promise<number>;
};
