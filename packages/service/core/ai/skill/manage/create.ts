import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import type { ClientSession } from '../../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../../common/mongo/sessionRun';
import { checkCreateResourceParent } from '../../../../common/parentFolder/depth';
import type { CreateSkillData } from './types';

/**
 * 创建个人 Skill 元数据，写入前校验父级文件夹链，防止复制等入口绕过目录类型约束。
 *
 * This only creates metadata. Initial SKILL.md/package/version setup is owned by
 * import/copy/async creation flows so package storage stays consistent.
 */
export async function createSkill(data: CreateSkillData, session?: ClientSession): Promise<string> {
  const effectiveTx = bridgeClientSessionToDbSession(session, 'main');
  const repo = injectRepo(AgentSkillRepoToken);
  const { skillId, ...createData } = data;

  await checkCreateResourceParent({
    parentId: createData.parentId,
    findResource: (id) =>
      repo.findTreeLinkById({
        id,
        teamId: createData.teamId,
        includeDeleted: true,
        tx: effectiveTx
      }),
    isFolder: false,
    isFolderType: (type) => type === AgentSkillTypeEnum.folder
  });

  const created = await repo.create({
    data: {
      ...(skillId ? { id: skillId } : {}),
      parentId: createData.parentId || null,
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      name: createData.name,
      description: createData.description,
      category: createData.category,
      ...(createData.avatar !== undefined ? { avatar: createData.avatar } : {}),
      teamId: createData.teamId,
      tmbId: createData.tmbId,
      ...(createData.inheritPermission !== undefined
        ? { inheritPermission: createData.inheritPermission }
        : {}),
      creationStatus: createData.creationStatus ?? AgentSkillCreationStatusEnum.ready,
      updateTime: new Date()
    },
    tx: effectiveTx
  });

  return created._id;
}
