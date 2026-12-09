import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import type {
  AgentSkillDTO,
  AgentSkillSummaryDTO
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
 * 传入 `fields: '_id'` 时仅投影与解析 `_id`（经 `findSubtreeIds`），隔离后代记录的无关历史脏字段。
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
}): Promise<AgentSkillSummaryDTO[]>;
export async function findSkillAndAllChildren(params: {
  teamId: string;
  skillId: string;
  fields?: string;
  includeDeleted?: boolean;
  session?: ClientSession;
  tx?: DbSession;
}): Promise<Array<{ _id: string }> | AgentSkillSummaryDTO[]>;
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
}): Promise<Array<{ _id: string }> | AgentSkillSummaryDTO[]> {
  const effectiveTx = resolveBridgedDbSession({
    session,
    tx,
    operationName: 'findSkillAndAllChildren'
  });
  const repo = injectRepo(AgentSkillRepoToken);
  const fieldTokens = fields?.trim().split(/\s+/).filter(Boolean);
  if (fieldTokens?.length === 1 && fieldTokens[0] === '_id') {
    const ids = await repo.findSubtreeIds({
      teamId,
      skillId,
      includeDeleted,
      tx: effectiveTx
    });

    if (ids.length === 0) {
      throw new Error('Skill not found');
    }

    return ids.map((_id) => ({ _id }));
  }

  const subtree = await repo.findSubtree({
    teamId,
    skillId,
    includeDeleted,
    tx: effectiveTx
  });

  if (subtree.length === 0) {
    throw new Error('Skill not found');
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
  const skill = await repo.findNodeById({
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
      repo.findNodeById({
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
