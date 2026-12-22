import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  getAgentSkillDetailStatus,
  isDeployableAgentSkill,
  isKnownAgentSkillSource,
  isKnownAgentSkillType,
  isOperablePersonalSkillNode,
  isPendingCreatableAgentSkill,
  isSelectableAgentSkill
} from '@fastgpt/global/core/ai/skill/utils';

describe('core/ai/skill/utils enum capability guards', () => {
  it('distinguishes known vs unknown skill sources and node types', () => {
    expect(isKnownAgentSkillSource(AgentSkillSourceEnum.personal)).toBe(true);
    expect(isKnownAgentSkillSource(AgentSkillSourceEnum.system)).toBe(true);
    expect(isKnownAgentSkillSource(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isKnownAgentSkillSource(undefined)).toBe(false);

    expect(isKnownAgentSkillType(AgentSkillTypeEnum.skill)).toBe(true);
    expect(isKnownAgentSkillType(AgentSkillTypeEnum.folder)).toBe(true);
    expect(isKnownAgentSkillType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isKnownAgentSkillType(undefined)).toBe(false);
  });

  it('requires both known source and valid node type for selectable, operable, and deployable checks', () => {
    expect(
      isSelectableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(true);
    expect(
      isSelectableAgentSkill({
        source: AgentSkillSourceEnum.system,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(true);
    expect(
      isSelectableAgentSkill({
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(false);
    expect(
      isSelectableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);
    expect(
      isSelectableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.folder
      })
    ).toBe(false);

    expect(
      isOperablePersonalSkillNode({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(true);
    expect(
      isOperablePersonalSkillNode({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.folder
      })
    ).toBe(true);
    expect(
      isOperablePersonalSkillNode({
        source: AgentSkillSourceEnum.system,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(false);
    expect(
      isOperablePersonalSkillNode({
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill
      })
    ).toBe(false);
    expect(
      isOperablePersonalSkillNode({
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);

    expect(
      isDeployableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready
      })
    ).toBe(true);
    expect(
      isDeployableAgentSkill({
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready
      })
    ).toBe(false);
    expect(
      isDeployableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        creationStatus: AgentSkillCreationStatusEnum.ready
      })
    ).toBe(false);
    expect(
      isDeployableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);

    expect(
      isPendingCreatableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.creating
      })
    ).toBe(true);
    expect(
      isPendingCreatableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.failed
      })
    ).toBe(true);
    expect(
      isPendingCreatableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.creating,
        currentVersionId: 'ver-1'
      })
    ).toBe(false);
    expect(
      isPendingCreatableAgentSkill({
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.creating
      })
    ).toBe(false);
    expect(
      isPendingCreatableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        creationStatus: AgentSkillCreationStatusEnum.creating
      })
    ).toBe(false);
    expect(
      isPendingCreatableAgentSkill({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: UNKNOWN_ENUM_VALUE
      })
    ).toBe(false);
  });

  it('maps skill detail states to terminal unsupported on unknown source/type/creationStatus', () => {
    expect(getAgentSkillDetailStatus(undefined)).toBe('loading');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-1'
      })
    ).toBe('ready');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: undefined,
        currentVersionId: 'ver-1'
      })
    ).toBe('ready');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: undefined
      })
    ).toBe('no_current_version');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.creating,
        currentVersionId: undefined
      })
    ).toBe('creating');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.failed,
        currentVersionId: undefined
      })
    ).toBe('create_failed');

    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: UNKNOWN_ENUM_VALUE,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-1'
      })
    ).toBe('unsupported');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.folder,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-1'
      })
    ).toBe('unsupported');
    expect(
      getAgentSkillDetailStatus({
        source: AgentSkillSourceEnum.personal,
        type: AgentSkillTypeEnum.skill,
        creationStatus: UNKNOWN_ENUM_VALUE,
        currentVersionId: 'ver-1'
      })
    ).toBe('unsupported');
    expect(
      getAgentSkillDetailStatus({
        source: UNKNOWN_ENUM_VALUE,
        type: AgentSkillTypeEnum.skill,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        currentVersionId: 'ver-1'
      })
    ).toBe('unsupported');
  });
});
