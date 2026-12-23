import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from './constants';
import type {
  AgentSkillCreationStatusRead,
  AgentSkillDetailType,
  AgentSkillSourceRead,
  AgentSkillTypeRead
} from './type';

const isKnownAgentSkillCreationStatus = (
  status: AgentSkillCreationStatusRead | undefined
): status is AgentSkillCreationStatusEnum =>
  status === AgentSkillCreationStatusEnum.creating ||
  status === AgentSkillCreationStatusEnum.ready ||
  status === AgentSkillCreationStatusEnum.failed;

/** 判断技能来源是否为当前版本已知枚举（personal / system）。 */
export const isKnownAgentSkillSource = (
  source: AgentSkillSourceRead | undefined
): source is AgentSkillSourceEnum =>
  source === AgentSkillSourceEnum.personal || source === AgentSkillSourceEnum.system;

/** 判断技能节点类型是否为当前版本已知枚举（skill / folder）。 */
export const isKnownAgentSkillType = (
  type: AgentSkillTypeRead | undefined
): type is AgentSkillTypeEnum =>
  type === AgentSkillTypeEnum.skill || type === AgentSkillTypeEnum.folder;

/** 判断技能条目是否允许被应用/提示词选择或打开详情（必须同时具备已知来源与 skill 类型）。 */
export const isSelectableAgentSkill = (skill: {
  source?: AgentSkillSourceRead;
  type?: AgentSkillTypeRead;
}): boolean => isKnownAgentSkillSource(skill.source) && skill.type === AgentSkillTypeEnum.skill;

/** 判断技能或目录节点是否允许执行个人域写/管理/拖拽/移动/批量操作（仅已知类型的个人节点）。 */
export const isOperablePersonalSkillNode = (skill: {
  source?: AgentSkillSourceRead;
  type?: AgentSkillTypeRead;
}): boolean => skill.source === AgentSkillSourceEnum.personal && isKnownAgentSkillType(skill.type);

/** 判断技能是否具备运行态沙箱部署与可操作就绪资格（已知来源、skill 类型且已就绪）。 */
export const isDeployableAgentSkill = (skill: {
  source?: AgentSkillSourceRead;
  type?: AgentSkillTypeRead;
  creationStatus?: AgentSkillCreationStatusRead;
}): boolean =>
  isKnownAgentSkillSource(skill.source) &&
  skill.type === AgentSkillTypeEnum.skill &&
  skill.creationStatus === AgentSkillCreationStatusEnum.ready;

/**
 * 判断记录是否属于当前版本异步创建 worker 可处理的待创建/失败重跑个人技能。
 * 仅允许 `source === personal`、`type === skill`、`creationStatus in (creating | failed)` 且尚未绑定 `currentVersionId`。
 */
export const isPendingCreatableAgentSkill = (skill: {
  source?: AgentSkillSourceRead;
  type?: AgentSkillTypeRead;
  creationStatus?: AgentSkillCreationStatusRead;
  currentVersionId?: string;
}): boolean =>
  skill.source === AgentSkillSourceEnum.personal &&
  skill.type === AgentSkillTypeEnum.skill &&
  (skill.creationStatus === AgentSkillCreationStatusEnum.creating ||
    skill.creationStatus === AgentSkillCreationStatusEnum.failed) &&
  !skill.currentVersionId;

export type AgentSkillDetailViewStatus =
  | 'loading'
  | 'unsupported'
  | 'creating'
  | 'create_failed'
  | 'no_current_version'
  | 'ready';

/** 将技能详情记录归类为详情页与编辑态沙盒的单一权威视图状态，区分不支持的跨版本字段、创建生命周期与可就绪态。 */
export const getAgentSkillDetailStatus = (
  detail?: Pick<AgentSkillDetailType, 'source' | 'type' | 'creationStatus' | 'currentVersionId'>
): AgentSkillDetailViewStatus => {
  if (!detail) return 'loading';

  const creationStatus = detail.creationStatus ?? AgentSkillCreationStatusEnum.ready;
  if (
    !isKnownAgentSkillSource(detail.source) ||
    detail.type !== AgentSkillTypeEnum.skill ||
    !isKnownAgentSkillCreationStatus(creationStatus)
  ) {
    return 'unsupported';
  }
  if (creationStatus === AgentSkillCreationStatusEnum.creating) {
    return 'creating';
  }
  if (creationStatus === AgentSkillCreationStatusEnum.failed) {
    return 'create_failed';
  }
  return detail.currentVersionId ? 'ready' : 'no_current_version';
};
