import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import {
  AgentSkillFieldNames,
  type AgentSkillDTO,
  type AgentSkillField
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { getFolderPathIndex } from '@fastgpt/global/common/parentFolder/tree';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import type { ClientSession } from '../../../../common/mongo';
import {
  bridgeClientSessionToDbSession,
  resolveBridgedDbSession
} from '../../../../common/mongo/sessionRun';
import { getFolderParentPathItems } from '../../../../common/parentFolder/ancestorIds';
import { checkCreateResourceParent } from '../../../../common/parentFolder/depth';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS.CREATION);
const AGENT_SKILL_FIELD_SET = new Set<string>(AgentSkillFieldNames);
const isAgentSkillField = (value: string): value is AgentSkillField =>
  AGENT_SKILL_FIELD_SET.has(value);

type SkillFolderPathItem = {
  _id: string;
  parentId: string | null;
  ancestorIds: string[];
  type: typeof AgentSkillTypeEnum.folder;
  name: string;
  avatar?: string;
};

/** 加载当前 Skill 目录树中的有效文件夹，并生成相对于浏览起点的祖先路径。 */
export const getSkillFolderListScope = async ({
  teamId,
  currentFolderId
}: {
  teamId: string;
  currentFolderId: string | null;
}): Promise<{ folders: SkillFolderPathItem[]; folderIds: string[] }> => {
  const folderDocs = await injectRepo(AgentSkillRepoToken).listActivePersonalFolders({ teamId });
  const folderNodes = folderDocs.map((folder) => ({
    id: folder._id,
    parentId: folder.parentId
  }));
  const paths = getFolderPathIndex({
    folders: folderNodes,
    currentFolderId,
    // 展示路径只用于定位文件夹，不施加“新建文件夹”的策略上限，否则深层历史目录会被直接过滤掉。
    maxDepth: defaultSubtreeMaxDepth
  });
  const folders = folderDocs.flatMap((folder) => {
    const ancestorIds = paths.get(folder._id);
    return ancestorIds === undefined
      ? []
      : [
          {
            _id: folder._id,
            parentId: folder.parentId,
            ancestorIds,
            type: AgentSkillTypeEnum.folder as const,
            name: folder.name,
            ...(folder.avatar ? { avatar: folder.avatar } : {})
          }
        ];
  });

  return { folders, folderIds: folders.map(({ _id }) => _id) };
};

/**
 * 递归查询一个 skill/folder 及其所有子节点。
 *
 * 删除、移动和权限同步都会依赖这个子树快照。传入 session / tx 时，整棵树的读取会参与同一个
 * 数据库事务，避免删除流程在事务内写入、事务外读子节点造成不一致。
 * 显式传入 `fields` 时按空格投影语义（支持正选、反选与 `-_id`）透传至 DAL 精确投影并隔离未消费字段；
 * 省略 `fields` 时返回完整 `AgentSkillDTO`。
 */
export async function findSkillAndAllChildren(params: {
  teamId: string;
  skillId: string;
  fields: '_id';
  includeDeleted?: boolean;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<Array<{ _id: string }>>;
export async function findSkillAndAllChildren(params: {
  teamId: string;
  skillId: string;
  fields?: undefined;
  includeDeleted?: boolean;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<AgentSkillDTO[]>;
export async function findSkillAndAllChildren(params: {
  teamId: string;
  skillId: string;
  fields?: string;
  includeDeleted?: boolean;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<Array<Partial<AgentSkillDTO>>>;
export async function findSkillAndAllChildren({
  teamId,
  skillId,
  fields,
  includeDeleted = false,
  session,
  tx
}: {
  teamId: string;
  skillId: string;
  fields?: string;
  includeDeleted?: boolean;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<Array<Partial<AgentSkillDTO>>> {
  const effectiveTx = resolveBridgedDbSession({
    session,
    tx,
    operationName: 'findSkillAndAllChildren'
  });

  // 投影修饰符完整判定表（1:1 对齐旧 Mongoose `AgentSkillsSchema` 无 `select: true/false` 时的 `applyPaths` + MongoDB 投影语义）：
  // 1. 未知/嵌套/非法修饰符（如 `unknownField`、`-+name`）一律 fail-closed 报错；
  // 2. 空/空白返回全量；`_id` 修饰符单独记录，且 `-_id` 优先级高于 `_id`（如 `_id -_id` / `-_id _id` 均排除 `_id`）；
  // 3. 含非 `_id` 反选（`-field`）时：同名正选被 `-field` 覆盖（`name -name` 等价 `-name`）；若仍混有其他非 `_id` 正选或 `+` 修饰符
  //    （如 `parentId -name`、`+name -currentRuntimeSkills`、`+_id -currentRuntimeSkills`）则抛混用错误；
  //    纯反选（含 `_id -field` / `-_id -field`）排除对应字段，仅当显式 `-_id` 时在返回前移除 `_id`；
  // 4. 无非 `_id` 反选且含非 `_id` 正选（`field`）时：进入正选模式，仅返回 `_id`（除非 `-_id`）与显式裸正选字段
  //    （`+field` 在无 `select: false` 的基线 Schema 下不额外带出字段，如 `name +parentId` 仅返回 `_id` 与 `name`）；
  // 5. 仅含 `_id`/`-_id`/`+...` 时：基线 `exclude === undefined` 会剥离全部 `+` 键——`-_id`（含 `-_id +name`）返回除 `_id` 外全量，
  //    `_id`（含 `_id +name` / `_id +_id`）仅返回 `_id`，纯 `+` 修饰符（如 `+name` / `+_id` / `+name +parentId`）返回全量。
  const parseSubtreeFields = (
    rawFields?: string
  ): { projectedFields?: readonly AgentSkillField[]; excludeId: boolean } => {
    const tokens = rawFields?.trim().split(/\s+/).filter(Boolean);
    if (!tokens || tokens.length === 0) {
      return { excludeId: false };
    }

    const bareIncluded: AgentSkillField[] = [];
    const excluded = new Set<AgentSkillField>();
    let hasPlusModifier = false;
    let hasIncludeId = false;
    let hasExcludeId = false;

    for (const rawToken of tokens) {
      const isExclude = rawToken.startsWith('-');
      const isPlus = rawToken.startsWith('+');
      const normalized = isExclude || isPlus ? rawToken.slice(1) : rawToken;
      if (!isAgentSkillField(normalized)) {
        throw new Error(`Unsupported findSkillAndAllChildren field projection: ${rawToken}`);
      }

      if (isPlus) {
        hasPlusModifier = true;
        continue;
      }

      if (normalized === '_id') {
        if (isExclude) {
          hasExcludeId = true;
        } else {
          hasIncludeId = true;
        }
        continue;
      }

      if (isExclude) {
        excluded.add(normalized);
      } else if (!bareIncluded.includes(normalized)) {
        bareIncluded.push(normalized);
      }
    }

    const excludeId = hasExcludeId;
    const remainingIncluded = bareIncluded.filter((field) => !excluded.has(field));

    if (excluded.size > 0) {
      if (remainingIncluded.length > 0 || hasPlusModifier) {
        throw new Error(`Cannot mix inclusion and exclusion in fields projection: ${rawFields}`);
      }
      return {
        projectedFields: AgentSkillFieldNames.filter((field) => !excluded.has(field)),
        excludeId
      };
    }

    if (remainingIncluded.length > 0) {
      return {
        projectedFields: ['_id', ...remainingIncluded],
        excludeId
      };
    }

    if (excludeId) {
      return { excludeId: true };
    }
    if (hasIncludeId) {
      return {
        projectedFields: ['_id'],
        excludeId: false
      };
    }
    return { excludeId: false };
  };

  const { projectedFields, excludeId } = parseSubtreeFields(fields);
  const repo = injectRepo(AgentSkillRepoToken);
  const subtree = await repo.findSubtree({
    teamId,
    skillId,
    ...(projectedFields ? { fields: projectedFields } : {}),
    includeDeleted,
    tx: effectiveTx
  });

  if (subtree.length === 0) {
    throw new Error('Skill not found');
  }

  if (excludeId) {
    return subtree.map(({ _id: _omittedId, ...rest }) => rest);
  }

  return subtree;
}

/**
 * 创建个人 Skill 文件夹；共享入口统一检查父级类型、父链和新建深度。
 */
export async function createSkillFolder(
  data: {
    name: string;
    description?: string;
    parentId?: string | null;
    teamId: string;
    tmbId: string;
    inheritPermission?: boolean;
  },
  session?: ClientSession
): Promise<AgentSkillDTO & { teamId: string; tmbId: string }> {
  const effectiveTx = bridgeClientSessionToDbSession(session, 'main');
  const repo = injectRepo(AgentSkillRepoToken);
  const { name, description, parentId, teamId, tmbId, inheritPermission } = data;

  await checkCreateResourceParent({
    parentId,
    findResource: (id) =>
      repo.findTreeLinkById({
        id,
        teamId,
        tx: effectiveTx
      }),
    isFolder: true,
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  const now = new Date();
  const folder = await repo.create({
    data: {
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal,
      parentId: parentId || null,
      name,
      description: description || '',
      category: [],
      teamId,
      tmbId,
      inheritPermission: inheritPermission ?? true,
      createTime: now,
      updateTime: now
    },
    tx: effectiveTx
  });

  return {
    ...folder,
    teamId: folder.teamId ?? teamId,
    tmbId: folder.tmbId ?? tmbId
  };
}

/**
 * 查询 Skill 面包屑，返回根到目标的顺序；遇到环、断链或遍历上限时截断展示路径。
 */
export async function getSkillFolderPath({
  skillId,
  type,
  teamId
}: {
  skillId: string | null;
  type: 'current' | 'parent';
  teamId: string;
}): Promise<{ parentId: string | null; parentName: string }[]> {
  if (!skillId) {
    return [];
  }

  const repo = injectRepo(AgentSkillRepoToken);
  const skill = await repo.findFolderPathNodeById({
    id: skillId,
    teamId
  });
  if (!skill) {
    return [];
  }

  const targetId = type === 'current' ? skillId : skill.parentId;
  return getFolderParentPathItems({
    folderId: targetId,
    findFolder: (id) =>
      repo.findFolderPathNodeById({
        id,
        teamId,
        type: AgentSkillTypeEnum.folder,
        source: AgentSkillSourceEnum.personal
      })
  });
}

/**
 * Update parent folders' updateTime recursively.
 *
 * This is fire-and-forget because it only improves list ordering; primary
 * skill mutations should not fail because ancestor timestamp refresh fails.
 */
export const updateParentFoldersUpdateTime = ({ parentId }: { parentId?: string | null }) => {
  if (!parentId) {
    return;
  }

  const repo = injectRepo(AgentSkillRepoToken);
  runInTransaction(
    async (tx) => {
      const existsId = new Set<string>();
      let currentId: string | null | undefined = parentId;
      while (true) {
        if (!currentId || existsId.has(currentId)) return;

        existsId.add(currentId);

        const parentSkill = await repo.touchUpdateTimeById({
          id: currentId,
          updateTime: new Date(),
          tx
        });
        if (!parentSkill) return;

        currentId = parentSkill.parentId;
      }
    },
    { repos: [AgentSkillRepoToken] }
  ).catch((err) => {
    logger.error('Failed to update parent folder updateTime', { error: err });
  });
};
