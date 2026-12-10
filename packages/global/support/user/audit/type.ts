import z from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';
import {
  fallbackEnum,
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum,
  type UnknownEnumValue
} from '../../../common/zod/enum';
import { AppTypeEnum, ToolTypeList } from '../../../core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '../../../core/dataset/constants';
import { AgentSkillTypeEnum } from '../../../core/ai/skill/constants';
import { AdminAuditEventEnum, TeamAuditEventList } from './constants';

export const TeamAuditScopeValues = ['member', 'system'] as const;
export type TeamAuditScope = (typeof TeamAuditScopeValues)[number];

/** 审计操作来源作用域读契约：未知跨版本作用域回退为 `'unknown'`；可选字段由调用方包 `.optional()` 或 `optionalNullToUndefined` 保留缺失语义。 */
export const TeamAuditScopeReadSchema = fallbackEnum(TeamAuditScopeValues);
export type TeamAuditScopeRead = z.infer<typeof TeamAuditScopeReadSchema>;

/** 审计操作来源作用域强校验契约（仅接受当前版本可识别与无损冷归档的 `member` / `system` 作用域）。 */
export const TeamAuditScopeWriteSchema = strictEnum(TeamAuditScopeValues, {
  reason:
    '审计作用域严格边界校验（冷归档在 pro 未于 JSONL 中透传 scope 时拒绝未知作用域，保留 MongoDB 原记录避免误删唯一副本）'
});

/** 团队审计事件读契约（列表响应与前端读边界共用，未识别的历史/跨版本事件统一回退为 `'unknown'`）。 */
export const TeamAuditEventReadSchema = fallbackEnum(TeamAuditEventList);
/** 团队审计事件写契约（拒绝写入非法团队审计事件）。 */
export const TeamAuditEventWriteSchema = strictEnum(TeamAuditEventList, {
  reason: '审计日志持久化写入强校验团队事件枚举，拒绝写入非法事件名'
});

/** 管理员审计事件读契约（DAL 管理员读视图、列表响应与前端读边界共用，未识别的历史/跨版本事件统一回退为 `'unknown'`）。 */
export const AdminAuditEventReadSchema = fallbackEnum(AdminAuditEventEnum);
/** 管理员审计事件写/筛选强校验契约（拒绝写入非法管理员事件，且避免 pro 侧将筛选空数组放宽为全量管理员日志）。 */
export const AdminAuditEventWriteSchema = strictEnum(AdminAuditEventEnum, {
  reason:
    '管理员审计日志写入强校验及筛选/导出事件入参强校验（pro 侧将空事件数组归一化为不限事件，禁止静默剔除未知事件导致放宽为全量管理员日志）'
});

/** 审计日志中所有受管实体类型；按显式枚举判别，便于展示头像/图标与构造跳转链接。 */
export enum AuditResourceTypeEnum {
  app = 'app',
  tool = 'tool',
  appFolder = 'appFolder',
  toolFolder = 'toolFolder',
  dataset = 'dataset',
  datasetFolder = 'datasetFolder',
  collection = 'collection',
  collectionFolder = 'collectionFolder',
  skill = 'skill',
  skillFolder = 'skillFolder',
  member = 'member',
  department = 'department',
  group = 'group',
  team = 'team',
  apiKey = 'apiKey',
  enterprise = 'enterprise',
  model = 'model',
  modelChannel = 'modelChannel'
}

const ToolAppTypes = new Set<string>([...ToolTypeList, AppTypeEnum.httpPlugin, AppTypeEnum.tool]);

/** 根据应用/工具类型快照分类审计资源，统一区分应用、工具与两类文件夹。 */
export const classifyAppAuditResourceType = (
  appType?: AppTypeEnum | string
): AuditResourceTypeEnum => {
  if (appType === AppTypeEnum.folder) return AuditResourceTypeEnum.appFolder;
  if (appType === AppTypeEnum.toolFolder) return AuditResourceTypeEnum.toolFolder;
  if (appType && ToolAppTypes.has(appType)) return AuditResourceTypeEnum.tool;
  return AuditResourceTypeEnum.app;
};

const CollectionAuditResourceTypeValues = [
  AuditResourceTypeEnum.collection,
  AuditResourceTypeEnum.collectionFolder
] as const;

const GeneralAuditResourceTypeValues = [
  AuditResourceTypeEnum.app,
  AuditResourceTypeEnum.tool,
  AuditResourceTypeEnum.appFolder,
  AuditResourceTypeEnum.toolFolder,
  AuditResourceTypeEnum.dataset,
  AuditResourceTypeEnum.datasetFolder,
  AuditResourceTypeEnum.skill,
  AuditResourceTypeEnum.skillFolder,
  AuditResourceTypeEnum.member,
  AuditResourceTypeEnum.department,
  AuditResourceTypeEnum.group,
  AuditResourceTypeEnum.team,
  AuditResourceTypeEnum.apiKey,
  AuditResourceTypeEnum.enterprise,
  AuditResourceTypeEnum.model,
  AuditResourceTypeEnum.modelChannel
] as const;

const CollectionAuditResourceTypeSchema = strictEnum(CollectionAuditResourceTypeValues, {
  reason: '审计资源持久化写入与集合分支判别强校验，拒绝写入非法集合资源类型'
});

const GeneralAuditResourceTypeSchema = strictEnum(GeneralAuditResourceTypeValues, {
  reason: '审计资源持久化写入强校验通用资源类型，拒绝写入非法资源类型'
});

const AuditCollectionTypeWriteSchema = strictEnum(DatasetCollectionTypeEnum, {
  reason: '审计资源持久化写入强校验集合细类枚举，拒绝写入非法集合类型'
});

const AuditCollectionTypeReadSchema = optionalFallbackEnum(DatasetCollectionTypeEnum);
const AuditResourceCurrentTypeReadSchema = optionalFallbackEnum(AuditResourceTypeEnum);
const GeneralAuditListResourceTypeReadSchema = requiredFallbackEnum(GeneralAuditResourceTypeValues);

const hasAuditResourceIdentity = (item: { id?: string; name?: string }) =>
  Boolean(item.id || item.name?.trim());

const auditResourceIdentityRefine = {
  message: 'Each audit resource must provide an id or a non-empty name'
};

const AuditResourceCommonFields = {
  id: z.string().trim().min(1).optional().meta({ description: '关联资源 ID' }),
  name: z.string().optional().meta({ description: '操作时的资源名称快照' }),
  avatar: z.string().optional().meta({ description: '资源头像或内置图标' }),
  deleted: z.boolean().optional().meta({
    description: '资源是否已删除或不存在；已删除资源仅展示文本不跳转'
  })
};

const CollectionAuditResourceBaseSchema = z.strictObject({
  type: CollectionAuditResourceTypeSchema.meta({ description: '操作时的集合资源类型快照' }),
  ...AuditResourceCommonFields,
  datasetId: ObjectIdSchema.optional().meta({
    description: '集合所属知识库 ID，用于列表/导出补齐知识库与构造详情页跳转',
    example: '68ad85a7463006c963799a05'
  }),
  parentId: ObjectIdSchema.optional().meta({
    description: '历史父级资源 ID（兼容旧集合记录所属知识库 ID）',
    example: '68ad85a7463006c963799a05'
  }),
  collectionType: AuditCollectionTypeWriteSchema.optional().meta({
    description: '操作时的集合类型，用于区分目录跳转和文件图标',
    example: DatasetCollectionTypeEnum.file
  })
});

const GeneralAuditResourceBaseSchema = z.strictObject({
  type: GeneralAuditResourceTypeSchema.meta({ description: '操作时的关联资源类型快照' }),
  ...AuditResourceCommonFields
});

/** 持久化审计资源快照：写入时记录名称/头像等快照字段，与 MongoDB 严格子文档保持一致。 */
export const AuditResourceSchema = z
  .union([CollectionAuditResourceBaseSchema, GeneralAuditResourceBaseSchema])
  .refine(hasAuditResourceIdentity, auditResourceIdentityRefine);
export type AuditResourceType = z.infer<typeof AuditResourceSchema>;
export type CollectionAuditResourceType = Extract<
  AuditResourceType,
  { type: AuditResourceTypeEnum.collection | AuditResourceTypeEnum.collectionFolder }
>;
export const AuditResourcesSchema = z.array(AuditResourceSchema);

const AuditListCurrentTypeField = {
  currentType: AuditResourceCurrentTypeReadSchema.meta({
    description: '资源当前实时类型；仅当列表实时补查发现类型已变化时返回，用于构造跳转路由'
  })
};

const CollectionAuditListExtraFields = {
  ...AuditListCurrentTypeField,
  datasetName: z.string().optional().meta({
    description: '列表与导出实时补齐的集合所属知识库最新名称，用于详情列首行展示'
  }),
  datasetDeleted: z.boolean().optional().meta({
    description: '集合所属知识库是否已删除，用于详情列展示知识库已被删除'
  })
};

const CollectionAuditListResourceSchema = z.object({
  type: CollectionAuditResourceTypeSchema.meta({ description: '操作时的集合资源类型快照' }),
  ...AuditResourceCommonFields,
  datasetId: ObjectIdSchema.optional().meta({
    description: '集合所属知识库 ID，用于列表/导出补齐知识库与构造详情页跳转',
    example: '68ad85a7463006c963799a05'
  }),
  parentId: ObjectIdSchema.optional().meta({
    description: '历史父级资源 ID（兼容旧集合记录所属知识库 ID）',
    example: '68ad85a7463006c963799a05'
  }),
  collectionType: AuditCollectionTypeReadSchema.meta({
    description: '操作时的集合类型，用于区分目录跳转和文件图标；未知跨版本集合类型降级省略',
    example: DatasetCollectionTypeEnum.file
  }),
  ...CollectionAuditListExtraFields
});

const GeneralAuditListResourceSchema = z.object({
  type: GeneralAuditListResourceTypeReadSchema.meta({
    description: '操作时的关联资源类型快照；未识别的历史或跨版本资源类型回退为 unknown'
  }),
  ...AuditResourceCommonFields,
  ...AuditListCurrentTypeField
});

/** 列表响应中的资源项：独立读契约（非 strictObject），兼容跨版本新增字段、未知资源类型回退为 unknown，以及未知 currentType/collectionType 单独降级省略。 */
export const AuditListResourceSchema = z
  .union([CollectionAuditListResourceSchema, GeneralAuditListResourceSchema])
  .refine(hasAuditResourceIdentity, auditResourceIdentityRefine);
export type AuditListResourceType = z.infer<typeof AuditListResourceSchema>;
export const AuditListResourcesSchema = z.array(AuditListResourceSchema);

export const isCollectionAuditResource = <
  T extends { type: AuditResourceTypeEnum | UnknownEnumValue }
>(
  item: T
): item is Extract<
  T,
  { type: AuditResourceTypeEnum.collection | AuditResourceTypeEnum.collectionFolder }
> =>
  item.type === AuditResourceTypeEnum.collection ||
  item.type === AuditResourceTypeEnum.collectionFolder;

const toOptionalIdString = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const str = String(value).trim();
  if (!str) return undefined;
  return ObjectIdSchema.safeParse(str).success ? str.toLowerCase() : str;
};

const toOptionalText = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const toOptionalObjectIdString = (value: unknown): string | undefined => {
  const str = toOptionalIdString(value);
  return str && ObjectIdSchema.safeParse(str).success ? str : undefined;
};

/** 构造单条审计资源快照，统一剔除空字段并在应用/工具/目录间做精确分类。 */
export const buildAppAuditResource = (
  app: {
    _id?: unknown;
    id?: unknown;
    name?: string | null;
    avatar?: string | null;
    type?: AppTypeEnum | string;
  },
  options?: { deleted?: boolean }
): AuditResourceType => ({
  type: classifyAppAuditResourceType(app.type),
  ...(toOptionalIdString(app._id ?? app.id) ? { id: toOptionalIdString(app._id ?? app.id) } : {}),
  ...(toOptionalText(app.name) ? { name: toOptionalText(app.name) } : {}),
  ...(toOptionalText(app.avatar) ? { avatar: toOptionalText(app.avatar) } : {}),
  ...(options?.deleted ? { deleted: true } : {})
});

export const buildDatasetAuditResource = (
  dataset: {
    _id?: unknown;
    id?: unknown;
    name?: string | null;
    avatar?: string | null;
    type?: DatasetTypeEnum | string;
  },
  options?: { deleted?: boolean }
): AuditResourceType => ({
  type:
    dataset.type === DatasetTypeEnum.folder
      ? AuditResourceTypeEnum.datasetFolder
      : AuditResourceTypeEnum.dataset,
  ...(toOptionalIdString(dataset._id ?? dataset.id)
    ? { id: toOptionalIdString(dataset._id ?? dataset.id) }
    : {}),
  ...(toOptionalText(dataset.name) ? { name: toOptionalText(dataset.name) } : {}),
  ...(toOptionalText(dataset.avatar) ? { avatar: toOptionalText(dataset.avatar) } : {}),
  ...(options?.deleted ? { deleted: true } : {})
});

export const buildCollectionAuditResource = (
  collection: {
    _id?: unknown;
    id?: unknown;
    datasetId?: unknown;
    name?: string | null;
    type?: DatasetCollectionTypeEnum;
  },
  options?: { deleted?: boolean }
): AuditResourceType => {
  const datasetId = toOptionalObjectIdString(collection.datasetId);
  return {
    type:
      collection.type === DatasetCollectionTypeEnum.folder
        ? AuditResourceTypeEnum.collectionFolder
        : AuditResourceTypeEnum.collection,
    ...(toOptionalIdString(collection._id ?? collection.id)
      ? { id: toOptionalIdString(collection._id ?? collection.id) }
      : {}),
    ...(toOptionalText(collection.name) ? { name: toOptionalText(collection.name) } : {}),
    ...(datasetId ? { datasetId } : {}),
    ...(collection.type ? { collectionType: collection.type } : {}),
    ...(options?.deleted ? { deleted: true } : {})
  };
};

export const buildSkillAuditResource = (
  skill: {
    _id?: unknown;
    id?: unknown;
    name?: string | null;
    avatar?: string | null;
    type?: AgentSkillTypeEnum | string;
  },
  options?: { deleted?: boolean }
): AuditResourceType => ({
  type:
    skill.type === AgentSkillTypeEnum.folder
      ? AuditResourceTypeEnum.skillFolder
      : AuditResourceTypeEnum.skill,
  ...(toOptionalIdString(skill._id ?? skill.id)
    ? { id: toOptionalIdString(skill._id ?? skill.id) }
    : {}),
  ...(toOptionalText(skill.name) ? { name: toOptionalText(skill.name) } : {}),
  ...(toOptionalText(skill.avatar) ? { avatar: toOptionalText(skill.avatar) } : {}),
  ...(options?.deleted ? { deleted: true } : {})
});

export const buildEntityAuditResource = ({
  type,
  id,
  name,
  avatar,
  deleted
}: {
  type: AuditResourceTypeEnum;
  id?: unknown;
  name?: string | null;
  avatar?: string | null;
  deleted?: boolean;
}): AuditResourceType | undefined => {
  const normalizedId = toOptionalIdString(id);
  const normalizedName = toOptionalText(name);
  if (!normalizedId && !normalizedName) return undefined;
  return {
    type,
    ...(normalizedId ? { id: normalizedId } : {}),
    ...(normalizedName ? { name: normalizedName } : {}),
    ...(toOptionalText(avatar) ? { avatar: toOptionalText(avatar) } : {}),
    ...(deleted ? { deleted: true } : {})
  };
};

/**
 * 兼容读取新结构化资源与历史仅存 `{ appId | datasetId | skillId | collectionId }` 的旧记录。
 */
export const normalizeStoredAuditResource = (raw: unknown): AuditResourceType | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;

  if (typeof record.type === 'string') {
    // 读路径单独归一化 collectionType，避免历史或跨版本未知集合细类导致整条集合资源被丢弃。
    const collectionType = AuditCollectionTypeReadSchema.parse(record.collectionType);
    const candidate = {
      type: record.type,
      ...(toOptionalIdString(record.id) ? { id: toOptionalIdString(record.id) } : {}),
      ...(typeof record.name === 'string' && record.name ? { name: record.name } : {}),
      ...(typeof record.avatar === 'string' && record.avatar ? { avatar: record.avatar } : {}),
      ...(toOptionalIdString(record.datasetId)
        ? { datasetId: toOptionalIdString(record.datasetId) }
        : {}),
      ...(toOptionalIdString(record.parentId)
        ? { parentId: toOptionalIdString(record.parentId) }
        : {}),
      ...(collectionType !== undefined ? { collectionType } : {}),
      ...(typeof record.deleted === 'boolean' ? { deleted: record.deleted } : {})
    };
    const parsed = AuditResourceSchema.safeParse(candidate);
    return parsed.success ? parsed.data : undefined;
  }

  // 历史记录：collectionId 优先于 datasetId（集合可能同时携带所属 datasetId）。
  const collectionId = toOptionalIdString(record.collectionId);
  if (collectionId) {
    const collectionType = AuditCollectionTypeReadSchema.parse(record.collectionType);
    const datasetId = toOptionalIdString(record.datasetId);
    const parsed = AuditResourceSchema.safeParse({
      type:
        collectionType === DatasetCollectionTypeEnum.folder
          ? AuditResourceTypeEnum.collectionFolder
          : AuditResourceTypeEnum.collection,
      id: collectionId,
      ...(datasetId ? { datasetId } : {}),
      ...(collectionType ? { collectionType } : {})
    });
    return parsed.success ? parsed.data : undefined;
  }

  const appId = toOptionalIdString(record.appId);
  if (appId) {
    const parsed = AuditResourceSchema.safeParse({
      type: classifyAppAuditResourceType(
        typeof record.appType === 'string' ? record.appType : undefined
      ),
      id: appId
    });
    return parsed.success ? parsed.data : undefined;
  }

  const skillId = toOptionalIdString(record.skillId);
  if (skillId) {
    const parsed = AuditResourceSchema.safeParse({
      type: AuditResourceTypeEnum.skill,
      id: skillId
    });
    return parsed.success ? parsed.data : undefined;
  }

  const datasetId = toOptionalIdString(record.datasetId);
  if (datasetId) {
    const parsed = AuditResourceSchema.safeParse({
      type: AuditResourceTypeEnum.dataset,
      id: datasetId
    });
    return parsed.success ? parsed.data : undefined;
  }

  return undefined;
};

// 兼容基线集合恢复继承权限写入的 `[{ datasetId }, { collectionId }]`：识别集合为操作目标并保留所属知识库作为 parentId。
const normalizeLegacyCollectionPair = (raw: unknown[]): AuditResourceType[] | undefined => {
  if (raw.length !== 2) return undefined;
  const [first, second] = raw;
  const isLegacyDatasetOnly = (item: unknown): item is Record<string, unknown> =>
    Boolean(
      item &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).type !== 'string' &&
      !(item as Record<string, unknown>).collectionId &&
      toOptionalObjectIdString((item as Record<string, unknown>).datasetId)
    );
  const isLegacyCollectionOnly = (item: unknown): item is Record<string, unknown> =>
    Boolean(
      item &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).type !== 'string' &&
      toOptionalIdString((item as Record<string, unknown>).collectionId)
    );

  const legacyPair =
    isLegacyDatasetOnly(first) && isLegacyCollectionOnly(second)
      ? { dataset: first, collection: second }
      : isLegacyCollectionOnly(first) && isLegacyDatasetOnly(second)
        ? { dataset: second, collection: first }
        : undefined;

  if (!legacyPair) return undefined;
  const merged = normalizeStoredAuditResource({
    ...legacyPair.collection,
    datasetId: legacyPair.collection.datasetId ?? legacyPair.dataset.datasetId
  });
  return merged ? [merged] : [];
};

export const normalizeStoredAuditResources = (raw: unknown): AuditResourceType[] | undefined => {
  if (!Array.isArray(raw)) return undefined;

  const legacyCollectionPair = normalizeLegacyCollectionPair(raw);
  if (legacyCollectionPair) return legacyCollectionPair;

  return raw
    .map((item) => normalizeStoredAuditResource(item))
    .filter((item): item is AuditResourceType => item !== undefined);
};

/**
 * 规范化列表展示用的资源数组：先按持久化快照校验，再单独校验可选 `currentType`，
 * 遇到未识别的导航枚举时仅忽略 `currentType`；遇到未识别的跨版本资源类型时回退为 `unknown` 并保留快照名称与 ID。
 */
export const normalizeAuditListResources = (raw: unknown): AuditListResourceType[] | undefined => {
  if (!Array.isArray(raw)) return undefined;

  const legacyCollectionPair = normalizeLegacyCollectionPair(raw);
  if (legacyCollectionPair) return legacyCollectionPair;

  const normalizeItem = (item: unknown): AuditListResourceType | undefined => {
    const stored = normalizeStoredAuditResource(item);
    if (!item || typeof item !== 'object') return stored;
    const record = item as Record<string, unknown>;
    const currentType = AuditResourceCurrentTypeReadSchema.parse(record.currentType);

    if (!stored) {
      if (typeof record.type !== 'string') return undefined;
      const collectionType = AuditCollectionTypeReadSchema.parse(record.collectionType);
      const datasetId = toOptionalObjectIdString(record.datasetId);
      const parentId = toOptionalObjectIdString(record.parentId);
      const datasetName =
        typeof record.datasetName === 'string' && record.datasetName.trim()
          ? record.datasetName.trim()
          : undefined;
      const datasetDeleted = record.datasetDeleted === true ? true : undefined;
      const parsedFallback = AuditListResourceSchema.safeParse({
        type: record.type,
        ...(toOptionalIdString(record.id) ? { id: toOptionalIdString(record.id) } : {}),
        ...(typeof record.name === 'string' && record.name ? { name: record.name } : {}),
        ...(typeof record.avatar === 'string' && record.avatar ? { avatar: record.avatar } : {}),
        ...(typeof record.deleted === 'boolean' ? { deleted: record.deleted } : {}),
        ...(currentType !== undefined ? { currentType } : {}),
        ...(datasetId ? { datasetId } : {}),
        ...(parentId ? { parentId } : {}),
        ...(collectionType !== undefined ? { collectionType } : {}),
        ...(datasetName ? { datasetName } : {}),
        ...(datasetDeleted ? { datasetDeleted } : {})
      });
      return parsedFallback.success ? parsedFallback.data : undefined;
    }

    const withCurrentType: AuditListResourceType =
      currentType !== undefined ? { ...stored, currentType } : stored;
    if (!isCollectionAuditResource(withCurrentType)) return withCurrentType;
    const datasetName =
      typeof record.datasetName === 'string' && record.datasetName.trim()
        ? record.datasetName.trim()
        : undefined;
    const datasetDeleted = record.datasetDeleted === true ? true : undefined;
    return {
      ...withCurrentType,
      ...(datasetName ? { datasetName } : {}),
      ...(datasetDeleted ? { datasetDeleted } : {})
    };
  };

  return raw.map(normalizeItem).filter((item): item is AuditListResourceType => item !== undefined);
};
