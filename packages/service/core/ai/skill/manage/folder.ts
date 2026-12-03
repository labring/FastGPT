import { checkCreateResourceParent } from '../../../../common/parentFolder/depth';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { AgentSkillSchemaType } from '@fastgpt/global/core/ai/skill/type';
import { getFolderParentPathItems } from '../../../../common/parentFolder/ancestorIds';
import { getFolderPathIndex } from '@fastgpt/global/common/parentFolder/tree';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import type { ClientSession } from '../../../../common/mongo';
import { mongoSessionRun } from '../../../../common/mongo/sessionRun';
import { runMongoSessionTasks } from '../../../../common/mongo/sessionTasks';
import { getLogger, LogCategories } from '../../../../common/logger';
import { MongoAgentSkills } from '../model/schema';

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
  const folderDocs = await MongoAgentSkills.find(
    {
      teamId,
      source: AgentSkillSourceEnum.personal,
      type: AgentSkillTypeEnum.folder,
      deleteTime: null
    },
    '_id parentId name avatar'
  ).lean();
  const folderNodes = folderDocs.map((folder) => ({
    id: String(folder._id),
    parentId: folder.parentId ? String(folder.parentId) : null
  }));
  const paths = getFolderPathIndex({
    folders: folderNodes,
    currentFolderId,
    // 展示路径只用于定位文件夹，不施加“新建文件夹”的策略上限，否则深层历史目录会被直接过滤掉。
    maxDepth: defaultSubtreeMaxDepth
  });
  const folders = folderDocs.flatMap((folder) => {
    const id = String(folder._id);
    const ancestorIds = paths.get(id);
    return ancestorIds === undefined
      ? []
      : [
          {
            _id: id,
            parentId: folder.parentId ? String(folder.parentId) : null,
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
 * 删除、移动和权限同步都会依赖这个子树快照。传入 session 时，整棵树的读取会参与同一个
 * Mongo transaction，避免删除流程在事务内写入、事务外读子节点造成不一致。
 */
export async function findSkillAndAllChildren({
  teamId,
  skillId,
  fields,
  includeDeleted = false,
  session
}: {
  teamId: string;
  skillId: string;
  fields?: string;
  includeDeleted?: boolean;
  session?: ClientSession;
}): Promise<AgentSkillSchemaType[]> {
  const deleteFilter = includeDeleted ? {} : { deleteTime: null };

  const find = async (id: string): Promise<AgentSkillSchemaType[]> => {
    const childrenQuery = MongoAgentSkills.find(
      {
        teamId,
        parentId: id,
        ...deleteFilter
      },
      fields
    );
    if (session) childrenQuery.session(session);
    const children = await childrenQuery.lean();

    let skills: AgentSkillSchemaType[] = children as AgentSkillSchemaType[];

    for (const child of children) {
      const grandChildren = await find(child._id);
      skills = skills.concat(grandChildren);
    }

    return skills;
  };

  const [skill, childSkills] = await runMongoSessionTasks(session, [
    () => {
      const skillQuery = MongoAgentSkills.findOne(
        { _id: skillId, teamId, ...deleteFilter },
        fields
      );
      if (session) skillQuery.session(session);
      return skillQuery.lean();
    },
    () => find(skillId)
  ]);

  if (!skill) {
    throw new Error('Skill not found');
  }

  return [skill as AgentSkillSchemaType, ...childSkills];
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
): Promise<AgentSkillSchemaType> {
  const { name, description, parentId, teamId, tmbId, inheritPermission } = data;

  await checkCreateResourceParent({
    parentId,
    findResource: (id) =>
      MongoAgentSkills.findOne({ _id: id, teamId: teamId, deleteTime: null }, '_id parentId type')
        .session(session ?? null)
        .lean(),
    isFolder: true,
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  const folder = new MongoAgentSkills({
    type: AgentSkillTypeEnum.folder,
    source: AgentSkillSourceEnum.personal,
    parentId: parentId || null,
    name,
    description: description || '',
    category: [],
    teamId,
    tmbId,
    inheritPermission: inheritPermission ?? true,
    createTime: new Date(),
    updateTime: new Date()
  });

  await folder.save({ session });
  return folder.toObject() as AgentSkillSchemaType;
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

  const skill = await MongoAgentSkills.findOne(
    { _id: skillId, teamId, deleteTime: null },
    'name parentId type'
  );
  if (!skill) {
    return [];
  }

  const targetId = type === 'current' ? skillId : (skill.parentId ?? null);
  return getFolderParentPathItems({
    folderId: targetId ? String(targetId) : null,
    findFolder: (id) =>
      MongoAgentSkills.findOne(
        {
          _id: id,
          teamId,
          type: AgentSkillTypeEnum.folder,
          source: AgentSkillSourceEnum.personal,
          deleteTime: null
        },
        'name parentId'
      ).lean()
  });
}

/**
 * Update parent folders' updateTime recursively.
 *
 * This is fire-and-forget because it only improves list ordering; primary
 * skill mutations should not fail because ancestor timestamp refresh fails.
 */
export const updateParentFoldersUpdateTime = ({ parentId }: { parentId?: string | null }) => {
  mongoSessionRun(async (session) => {
    const existsId = new Set<string>();
    let currentId: string | null | undefined = parentId;
    while (true) {
      if (!currentId || existsId.has(currentId)) return;

      existsId.add(currentId);

      const parentSkill = await MongoAgentSkills.findById(currentId, 'parentId updateTime');
      if (!parentSkill) return;

      parentSkill.updateTime = new Date();
      await parentSkill.save({ session });

      currentId = parentSkill.parentId ?? null;
    }
  }).catch((err) => {
    logger.error('Failed to update parent folder updateTime', { error: err });
  });
};
