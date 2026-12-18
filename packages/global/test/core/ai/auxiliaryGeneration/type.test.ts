import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  AuxiliaryGenerationChatFileSchema,
  ChatAgentConfigFormDataSchema,
  ChatAgentHelperMetadataSchema,
  ChatAgentPromptRefVersionSchema
} from '../../../../core/ai/auxiliaryGeneration/type';
import {
  SelectedAgentSkillItemTypeSchema,
  StoredSelectedAgentSkillItemTypeSchema
} from '../../../../core/app/formEdit/type';
import { ChatFileTypeEnum } from '../../../../core/chat/constants';
import { refFromSkill } from '../../../../core/workflow/node/agent/promptRef/registry';
import { SelectedDatasetSchema } from '../../../../core/workflow/type/io';
import {
  GetSkillFolderPathQuerySchema,
  ListSkillsV2QuerySchema
} from '../../../../openapi/core/ai/skill/api';
import { ChatAgentConfigLoadBodySchema } from '../../../../openapi/core/chat/chatAgentHelper/config';

describe('ChatAgentHelperMetadataSchema', () => {
  it('keeps modelId and strips unknown fields from the internal model config', () => {
    expect(
      ChatAgentHelperMetadataSchema.parse({
        modelConfig: {
          modelId: '68ad85a7463006c963799a05',
          model: 'gpt-4.1-mini',
          unknownField: true
        }
      }).modelConfig
    ).toEqual({ modelId: '68ad85a7463006c963799a05' });
  });
});

describe('ChatAgentConfigFormDataSchema', () => {
  it('allows datasets with missing or legacy null avatar', () => {
    const parsed = ChatAgentConfigFormDataSchema.parse({
      datasets: [
        {
          datasetId: '68ad85a7463006c963799a05',
          name: 'KB',
          vectorModel: { model: 'text-embedding-3-small' }
        },
        {
          datasetId: '68ad85a7463006c963799a06',
          avatar: null,
          name: 'Legacy KB',
          vectorModel: { model: 'text-embedding-3-small' }
        }
      ]
    });
    expect(parsed.datasets[0]?.avatar).toBeUndefined();
    expect(parsed.datasets[1]?.avatar).toBeUndefined();
    expect(
      SelectedDatasetSchema.parse({
        datasetId: '68ad85a7463006c963799a06',
        avatar: null,
        name: 'Legacy KB',
        vectorModel: { model: 'text-embedding-3-small' }
      }).avatar
    ).toBeUndefined();
  });
});

describe('AuxiliaryGeneration, Skill filter & SelectedAgentSkill enum boundaries', () => {
  it('reuses ChatFileTypeReadSchema to degrade unknown attachment types to unknown', () => {
    expect(
      AuxiliaryGenerationChatFileSchema.parse({
        type: 'future_media',
        key: 'k1',
        name: 'demo.bin'
      }).type
    ).toBe(ChatFileTypeEnum.unknown);
    expect(
      AuxiliaryGenerationChatFileSchema.parse({
        type: ChatFileTypeEnum.image,
        key: 'k2',
        name: 'demo.png'
      }).type
    ).toBe(ChatFileTypeEnum.image);
  });

  it('degrades unknown deprecated promptRefVersion to undefined while preserving v1, v2, and omitted', () => {
    expect(ChatAgentPromptRefVersionSchema.parse('v1')).toBe('v1');
    expect(ChatAgentPromptRefVersionSchema.parse('v2')).toBe('v2');
    expect(ChatAgentPromptRefVersionSchema.parse('v3')).toBeUndefined();
    expect(ChatAgentHelperMetadataSchema.parse({ promptRefVersion: 'v3' }).promptRefVersion).toBe(
      undefined
    );

    const omittedLoadBody = ChatAgentConfigLoadBodySchema.parse({
      appId: '67f4c91c79a4d61b1f116b2a',
      chatId: 'c1',
      responseChatItemId: 'r1'
    });
    expect(Object.hasOwn(omittedLoadBody, 'promptRefVersion')).toBe(false);
    expect(
      ChatAgentConfigLoadBodySchema.parse({
        appId: '67f4c91c79a4d61b1f116b2a',
        chatId: 'c1',
        responseChatItemId: 'r1',
        promptRefVersion: 'v3'
      }).promptRefVersion
    ).toBeUndefined();
  });

  it('separates SelectedAgentSkill read vs write source boundaries and marks unknown source as inferred in refFromSkill', () => {
    const readItem = SelectedAgentSkillItemTypeSchema.parse({
      skillId: 's1',
      source: 'marketplace_v2',
      name: 'Future Skill'
    });
    expect(readItem.source).toBe(UNKNOWN_ENUM_VALUE);
    expect(refFromSkill({ skillId: 's1', source: readItem.source }).sourceInferred).toBe(true);

    expect(
      StoredSelectedAgentSkillItemTypeSchema.safeParse({
        skillId: 's1',
        source: 'marketplace_v2'
      }).success
    ).toBe(false);
    expect(
      StoredSelectedAgentSkillItemTypeSchema.safeParse({
        skillId: 's1',
        source: 'personal'
      }).success
    ).toBe(true);
  });

  it('strictly rejects invalid Skill list filter and folder path type params', () => {
    expect(ListSkillsV2QuerySchema.safeParse({ source: 'invalid_source' }).success).toBe(false);
    expect(ListSkillsV2QuerySchema.safeParse({ category: 'invalid_cat' }).success).toBe(false);
    expect(ListSkillsV2QuerySchema.safeParse({ type: 'invalid_type' }).success).toBe(false);
    expect(GetSkillFolderPathQuerySchema.safeParse({ type: 'invalid_mode' }).success).toBe(false);
    expect(GetSkillFolderPathQuerySchema.safeParse({ type: 'current' }).success).toBe(true);
  });
});
