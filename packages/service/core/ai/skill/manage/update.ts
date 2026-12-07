import { AgentSkillCreationStatusEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { RuntimeSkillMetadataType } from '@fastgpt/global/core/ai/skill/type';
import type { ClientSession } from '../../../../common/mongo';
import { MongoAgentSkills } from '../model/schema';
import type { UpdateSkillData } from './types';

type UpdateCurrentVersionParams = {
  skillId: string;
  currentVersionId: string;
  runtimeSkills: RuntimeSkillMetadataType[];
  updateTime?: Date;
  session?: ClientSession;
};

/**
 * Update skill metadata and return the pre-update avatar snapshot hit by this write
 * so callers can schedule S3 avatar TTL transitions against the actual replaced value.
 *
 * This function intentionally does not update SKILL.md/package content. Content
 * changes must go through version/deploy flows so the current version pointer stays valid.
 */
export async function updateSkill({
  skillId,
  data,
  session
}: {
  skillId: string;
  data: UpdateSkillData;
  session?: ClientSession;
}): Promise<{ avatar?: string | null } | null> {
  const updateData = {
    ...data,
    updateTime: new Date()
  };

  return MongoAgentSkills.findOneAndUpdate(
    { _id: skillId, deleteTime: null },
    { $set: updateData },
    { session, new: false, projection: { avatar: 1 } }
  ).lean<{ avatar?: string | null }>();
}

/**
 * 将当前可用的 version id 绑定到 skill，并把创建状态标记为 ready。
 *
 * 这里返回 matchedCount，而不是在 skill 行消失时抛错。异步创建可能在用户删除
 * pending skill 后才完成，调用方会依赖这个 boolean 判断刚上传的包是否需要清理。
 */
export async function updateCurrentVersion({
  skillId,
  currentVersionId,
  runtimeSkills,
  updateTime = new Date(),
  session
}: UpdateCurrentVersionParams): Promise<boolean> {
  const result = await MongoAgentSkills.updateOne(
    { _id: skillId, deleteTime: null },
    {
      $set: {
        currentVersionId,
        currentRuntimeSkills: runtimeSkills,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        updateTime
      },
      $unset: {
        creationError: '',
        creationPayload: ''
      }
    },
    { session }
  );

  return result.matchedCount > 0;
}

/**
 * 将异步创建的 skill 标记为失败，并保留可见行用于删除和问题诊断。
 *
 * 仅允许仍处于 creating 且未绑定 currentVersionId 的有效记录原子转为 failed，
 * 避免事务已提交但回执丢失或并发重投时覆盖已就绪状态。
 * `$unset.creationPayload` 仅用于清理历史版本遗留的创建期临时字段。
 */
export async function updateSkillCreationFailed({
  skillId,
  error,
  session
}: {
  skillId: string;
  error: string;
  session?: ClientSession;
}): Promise<void> {
  await MongoAgentSkills.updateOne(
    {
      _id: skillId,
      deleteTime: null,
      creationStatus: AgentSkillCreationStatusEnum.creating,
      currentVersionId: null
    },
    {
      $set: {
        creationStatus: AgentSkillCreationStatusEnum.failed,
        creationError: error,
        updateTime: new Date()
      },
      $unset: {
        creationPayload: ''
      }
    },
    { session }
  );
}
