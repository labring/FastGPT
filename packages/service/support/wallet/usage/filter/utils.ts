import {
  runChannels,
  UsageSourceEnum,
  type UsageCategory,
  type UsageScene
} from '@fastgpt/global/support/wallet/usage/constants';
import type {
  UsageCategoryFilter,
  UsageTeamQueryFilter
} from '@fastgpt/dal/db/repos/usage/repo.type';
import type {
  UsageCommonFilters,
  UsageFilterContext
} from '@fastgpt/global/support/wallet/usage/filter';

export type UsageDepartment = {
  _id: string;
  path: string;
  pathId: string;
  name: string;
  avatar?: string;
};

export type ResolvedUsageScope =
  | { kind: 'self'; tmbId: string }
  | { kind: 'all' }
  | { kind: 'members'; ids: [string, ...string[]] }
  | { kind: 'none' };

export type UsageScopeResult = {
  scope: ResolvedUsageScope;
  context: UsageFilterContext;
  departments: UsageDepartment[];
  directoryId?: string;
};

/** 路径由 pathId 段组成；根组织覆盖整棵树，其他节点必须按完整段边界匹配。 */
export const isUsageDepartmentDescendant = (
  department: UsageDepartment,
  ancestor: UsageDepartment
) => {
  if (department._id === ancestor._id) return true;
  if (ancestor.path === '' && ancestor.pathId === '') return true;
  const prefix = `${ancestor.path}/${ancestor.pathId}`;
  return department.path === prefix || department.path.startsWith(`${prefix}/`);
};

/**
 * 展开已选部门列表为包含自身及全部下属子部门的部门 ID 集合。
 * UI 上父子部门独立勾选；查询时选中某个部门会覆盖其整棵子部门树，不存在的部门 ID 自动忽略。
 */
export const getUsageDepartmentSubtreeIds = ({
  departments,
  ids
}: {
  departments: UsageDepartment[];
  ids: string[];
}) => {
  const departmentMap = new Map(departments.map((item) => [item._id, item]));
  const selectedOrgs = ids.flatMap((id) => {
    const org = departmentMap.get(id);
    return org ? [org] : [];
  });
  const subtreeIds = new Set<string>();
  for (const department of departments) {
    if (selectedOrgs.some((ancestor) => isUsageDepartmentDescendant(department, ancestor))) {
      subtreeIds.add(department._id);
    }
  }
  return subtreeIds;
};

type LegacyOrigin = {
  usageCategory?: UsageCategory;
  usageScene?: UsageScene;
  sourceChannel: UsageCommonFilters['sourceChannel'];
};

/** 已发布的固定项目键。只匹配没有应用或 Skill 目标的独立账单。 */
const internalNames = new Map<string, LegacyOrigin>([
  [
    'common:support.wallet.usage.Audio Speech',
    { usageCategory: 'tts', usageScene: 'tts', sourceChannel: 'internal' }
  ],
  [
    'common:support.wallet.usage.Whisper',
    { usageCategory: 'stt', usageScene: 'stt', sourceChannel: 'internal' }
  ],
  ...['account_usage:dataset_search', 'account_usage:search_test'].map(
    (name) =>
      [
        name,
        { usageCategory: 'dataset', usageScene: 'searchTest', sourceChannel: 'internal' }
      ] as const
  )
]);
const channels: Partial<Record<UsageSourceEnum, LegacyOrigin['sourceChannel']>> = runChannels;
const bySource = (source: UsageSourceEnum): LegacyOrigin => {
  switch (source) {
    case UsageSourceEnum.training:
      return { usageCategory: 'dataset', usageScene: 'training', sourceChannel: 'internal' };
    case UsageSourceEnum.pdfParse:
      return { usageCategory: 'dataset', usageScene: 'fileParse', sourceChannel: 'internal' };
    case UsageSourceEnum.evaluation:
      return { usageCategory: 'evaluation', usageScene: 'evaluation', sourceChannel: 'internal' };
    case UsageSourceEnum.code_copilot:
      return { usageCategory: 'buildAssist', usageScene: 'codeCopilot', sourceChannel: 'internal' };
    case UsageSourceEnum.optimize_prompt:
      return {
        usageCategory: 'buildAssist',
        usageScene: 'promptOptimization',
        sourceChannel: 'internal'
      };
    case UsageSourceEnum.assist_generate_skill:
      return {
        usageCategory: 'buildAssist',
        usageScene: 'skillGenerate',
        sourceChannel: 'internal'
      };
    default:
      return { usageCategory: 'appRun', usageScene: 'appUsage', sourceChannel: channels[source] };
  }
};
const sources = Object.values(UsageSourceEnum);

/** 历史查询与投影复用同一字典。仅来源为 fastgpt 时无法区分无目标的平台操作。 */
export const resolveUsageOrigin = (row: {
  usageCategory?: UsageCategory;
  usageScene?: UsageScene;
  sourceChannel?: LegacyOrigin['sourceChannel'];
  appId?: string;
  skillId?: string;
  appName: string;
  source: string;
}): Partial<LegacyOrigin> => {
  if (row.usageCategory)
    return {
      usageCategory: row.usageCategory,
      usageScene: row.usageScene,
      sourceChannel: row.sourceChannel
    };
  const named = !row.appId && !row.skillId ? internalNames.get(row.appName) : undefined;
  if (named) return named;
  if (row.source === 'fastgpt' && !row.appId) return { sourceChannel: 'web' };
  const source = sources.find((value) => value === row.source);
  return source ? bySource(source) : {};
};

const usageFilter = (filters: UsageCommonFilters): UsageCategoryFilter | undefined => {
  const { usageCategory: category, usageScenes: scenes = [], sourceChannel } = filters;
  if (!category && !sourceChannel) return;
  const matches = (origin: LegacyOrigin) =>
    (!category || origin.usageCategory === category) &&
    (!scenes.length ||
      (origin.usageScene && scenes.some((scene) => scene === origin.usageScene))) &&
    (!sourceChannel || origin.sourceChannel === sourceChannel);
  return {
    category,
    scenes,
    sourceChannel,
    legacySources: sources.filter((source) => matches(bySource(source))),
    legacyNames: [...internalNames].filter(([, origin]) => matches(origin)).map(([name]) => name),
    excludedNames: [...internalNames.keys()]
  };
};

export const buildUsageTeamFilter = ({
  teamId,
  scope,
  filters,
  legacy = false
}: {
  teamId: string;
  scope: ResolvedUsageScope;
  filters: UsageCommonFilters;
  legacy?: boolean;
}): { filter: UsageTeamQueryFilter; categoryFilter?: UsageCategoryFilter } => ({
  categoryFilter: usageFilter(filters),
  filter: {
    teamId: String(teamId),
    scope,
    dateStart: new Date(filters.dateStart ?? 0),
    dateEnd: new Date(filters.dateEnd ?? Date.now()),
    ...(filters.sources?.length
      ? { sources: filters.sources }
      : legacy && filters.sources !== undefined
        ? { sources: [] }
        : {}),
    ...(filters.projectName ? { projectName: filters.projectName } : {})
  }
});
