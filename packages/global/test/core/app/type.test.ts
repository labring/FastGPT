import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  AppChatConfigTypeSchema,
  AppDatasetSearchParamsTypeSchema,
  AppResourceSchema,
  AppResourceTypeSchema,
  AppStorageVersionOptionalReadSchema,
  AppStorageVersionWriteSchema,
  AppTTSConfigReadSchema,
  AppTTSConfigTypeReadSchema,
  AppTTSConfigTypeSchema,
  AppTemplateSchema,
  AppTemplateStorageSchema,
  AppTemplateUserGuideOptionalReadSchema,
  AppTemplateUserGuideReadSchema,
  AppTemplateUserGuideSchema,
  AppTypeReadSchema,
  AppTypeWriteSchema,
  ReferencedAppSchema,
  normalizeChatConfigTtsForRead,
  isAgentAppType,
  isAppFolderType,
  isKnownAppTemplateUserGuideType,
  isKnownAppType,
  isMcpPublishableAppType,
  isStandardAppFolderType,
  isToolAppType,
  isToolSetAppType
} from '@fastgpt/global/core/app/type';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  migrateWorkflowToCurrent,
  normalizeStoredWorkflowTtsForRead
} from '@fastgpt/global/common/workflow/migration';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';

describe('AppChatConfigTypeSchema', () => {
  it('should reject old boolean questionGuide format', () => {
    expect(AppChatConfigTypeSchema.safeParse({ questionGuide: true }).success).toBe(false);
    expect(AppChatConfigTypeSchema.safeParse({ questionGuide: false }).success).toBe(false);
  });

  it('should keep questionGuide object format', () => {
    const questionGuide = {
      open: true,
      model: 'gpt-5',
      customPrompt: 'test prompt'
    };

    expect(AppChatConfigTypeSchema.parse({ questionGuide }).questionGuide).toEqual(questionGuide);
  });

  it('should keep welcomeConfig fields', () => {
    const result = AppChatConfigTypeSchema.parse({
      welcomeConfig: {
        welcomeText: 'hello',
        welcomeQuestions: ['question one']
      }
    });

    expect(result.welcomeConfig).toEqual({
      welcomeText: 'hello',
      welcomeQuestions: ['question one']
    });
  });

  it('should validate and keep entry point fields', () => {
    const entryPoints = [
      { id: 'knowledge', name: 'Knowledge Q&A', icon: '/icons/knowledge.svg' },
      { id: 'writing', name: 'Writing' }
    ];

    expect(AppChatConfigTypeSchema.parse({ entryPoints }).entryPoints).toEqual(entryPoints);
    expect(
      AppChatConfigTypeSchema.safeParse({
        entryPoints: [{ id: 'invalid', name: 'Invalid', icon: 1 }]
      }).success
    ).toBe(false);
    expect(
      AppChatConfigTypeSchema.safeParse({
        entryPoints: [
          { id: 'first', name: 'Same name' },
          { id: 'second', name: ' Same name ' }
        ]
      }).success
    ).toBe(false);
  });

  it('should normalize null optional chat config fields to undefined', () => {
    const result = AppChatConfigTypeSchema.parse({
      welcomeText: null,
      welcomeConfig: null,
      variables: null,
      autoExecute: null,
      questionGuide: null,
      ttsConfig: null,
      whisperConfig: null,
      scheduledTriggerConfig: null,
      chatInputGuide: null,
      fileSelectConfig: null,
      entryPoints: null,
      instruction: null
    });

    expect(result.welcomeText).toBeUndefined();
    expect(result.welcomeConfig).toBeUndefined();
    expect(result.variables).toBeUndefined();
    expect(result.autoExecute).toBeUndefined();
    expect(result.questionGuide).toBeUndefined();
    expect(result.ttsConfig).toBeUndefined();
    expect(result.whisperConfig).toBeUndefined();
    expect(result.scheduledTriggerConfig).toBeUndefined();
    expect(result.chatInputGuide).toBeUndefined();
    expect(result.fileSelectConfig).toBeUndefined();
    expect(result.entryPoints).toBeUndefined();
    expect(result.instruction).toBeUndefined();
  });

  it('should fill option label with value when variable option label is missing', () => {
    const result = AppChatConfigTypeSchema.parse({
      variables: [
        {
          key: 'newSelect',
          label: 'New Select',
          type: VariableInputEnum.select,
          description: '',
          list: [{ value: 'option-a' }]
        },
        {
          key: 'legacySelect',
          label: 'Legacy Select',
          type: VariableInputEnum.select,
          description: '',
          enums: [{ value: 'legacy-option' }]
        }
      ]
    });

    expect(result.variables?.[0].list).toEqual([{ label: 'option-a', value: 'option-a' }]);
    expect(result.variables?.[1].enums).toEqual([
      { label: 'legacy-option', value: 'legacy-option' }
    ]);
  });
});

describe('AppTypeEnum SSOT read/write boundaries & pure guards', () => {
  it('enforces write-strict and read-wide semantics for the same unknown app type', () => {
    for (const knownType of Object.values(AppTypeEnum)) {
      expect(AppTypeWriteSchema.parse(knownType)).toBe(knownType);
      expect(AppTypeReadSchema.parse(knownType)).toBe(knownType);
      expect(isKnownAppType(knownType)).toBe(true);
    }

    expect(AppTypeWriteSchema.safeParse('future_app_type').success).toBe(false);
    expect(AppTypeWriteSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);
    expect(AppTypeReadSchema.parse('future_app_type')).toBe(UNKNOWN_ENUM_VALUE);
    expect(AppTypeReadSchema.parse(undefined)).toBe(UNKNOWN_ENUM_VALUE);
    expect(isKnownAppType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isKnownAppType('future_app_type')).toBe(false);
    expect(isKnownAppType(undefined)).toBe(false);
  });

  it('classifies folder, agent, tool, toolSet, and MCP-publishable types safely for unknown inputs', () => {
    expect(isAppFolderType(AppTypeEnum.folder)).toBe(true);
    expect(isAppFolderType(AppTypeEnum.toolFolder)).toBe(true);
    expect(isAppFolderType(AppTypeEnum.simple)).toBe(false);
    expect(isAppFolderType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isAppFolderType(undefined)).toBe(false);

    expect(isStandardAppFolderType(AppTypeEnum.folder)).toBe(true);
    expect(isStandardAppFolderType(AppTypeEnum.toolFolder)).toBe(true);
    expect(isStandardAppFolderType(AppTypeEnum.httpPlugin)).toBe(false);
    expect(isStandardAppFolderType(UNKNOWN_ENUM_VALUE)).toBe(false);

    expect(isAgentAppType(AppTypeEnum.simple)).toBe(true);
    expect(isAgentAppType(AppTypeEnum.chatAgent)).toBe(true);
    expect(isAgentAppType(AppTypeEnum.workflow)).toBe(true);
    expect(isAgentAppType(AppTypeEnum.workflowTool)).toBe(false);
    expect(isAgentAppType(UNKNOWN_ENUM_VALUE)).toBe(false);

    expect(isToolAppType(AppTypeEnum.workflowTool)).toBe(true);
    expect(isToolAppType(AppTypeEnum.mcpToolSet)).toBe(true);
    expect(isToolAppType(AppTypeEnum.httpToolSet)).toBe(true);
    expect(isToolAppType(AppTypeEnum.simple)).toBe(false);
    expect(isToolAppType(UNKNOWN_ENUM_VALUE)).toBe(false);

    expect(isToolSetAppType(AppTypeEnum.mcpToolSet)).toBe(true);
    expect(isToolSetAppType(AppTypeEnum.httpToolSet)).toBe(true);
    expect(isToolSetAppType(AppTypeEnum.workflowTool)).toBe(false);
    expect(isToolSetAppType(UNKNOWN_ENUM_VALUE)).toBe(false);

    expect(isMcpPublishableAppType(AppTypeEnum.simple)).toBe(true);
    expect(isMcpPublishableAppType(AppTypeEnum.chatAgent)).toBe(true);
    expect(isMcpPublishableAppType(AppTypeEnum.workflow)).toBe(true);
    expect(isMcpPublishableAppType(AppTypeEnum.workflowTool)).toBe(true);
    expect(isMcpPublishableAppType(AppTypeEnum.folder)).toBe(false);
    expect(isMcpPublishableAppType(UNKNOWN_ENUM_VALUE)).toBe(false);
  });

  it('validates storage version strictly on write and degrades unknown version to undefined on read', () => {
    expect(AppStorageVersionWriteSchema.parse('v2')).toBe('v2');
    expect(AppStorageVersionWriteSchema.safeParse('v3').success).toBe(false);

    expect(AppStorageVersionOptionalReadSchema.parse('v2')).toBe('v2');
    expect(AppStorageVersionOptionalReadSchema.parse('v3')).toBeUndefined();
    expect(AppStorageVersionOptionalReadSchema.parse(null)).toBeUndefined();
    expect(AppStorageVersionOptionalReadSchema.parse(undefined)).toBeUndefined();
  });

  it('falls back unknown TTS config type to none on read (never unknown) while rejecting on write', () => {
    for (const knownMode of ['none', 'web', 'model'] as const) {
      expect(AppTTSConfigTypeReadSchema.parse(knownMode)).toBe(knownMode);
      expect(AppTTSConfigTypeSchema.parse({ type: knownMode }).type).toBe(knownMode);
      expect(AppTTSConfigReadSchema.parse({ type: knownMode }).type).toBe(knownMode);
    }

    expect(AppTTSConfigTypeSchema.safeParse({ type: 'future_tts' }).success).toBe(false);

    expect(AppTTSConfigTypeReadSchema.parse('future_tts')).toBe('none');
    expect(AppTTSConfigTypeReadSchema.parse('future_tts')).not.toBe(UNKNOWN_ENUM_VALUE);
    expect(
      AppTTSConfigReadSchema.parse({ type: 'future_tts', model: 'legacy-tts', speed: 1.2 })
    ).toEqual({
      type: 'none',
      model: 'legacy-tts',
      speed: 1.2
    });

    // 读侧辅助归一化不补出缺省 ttsConfig，仅在存在未知模式时安全降级为 none。
    expect(normalizeChatConfigTtsForRead({ welcomeText: 'hi' })).toEqual({ welcomeText: 'hi' });
    expect(
      normalizeChatConfigTtsForRead({
        welcomeText: 'hi',
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      })
    ).toEqual({
      welcomeText: 'hi',
      ttsConfig: { type: 'none', model: 'legacy-tts' }
    });

    // 存量工作流读侧迁移（旧 userGuide 节点 tts 输入作为唯一来源）降级为 none，写入迁移保持严格拒绝。
    const rawWorkflowWithFutureTts = {
      nodes: [
        {
          nodeId: 'legacy-guide',
          flowNodeType: 'userGuide',
          name: 'Legacy Guide',
          inputs: [
            {
              key: NodeInputKeyEnum.tts,
              label: 'TTS',
              renderTypeList: ['hidden'],
              value: { type: 'future_tts', model: 'legacy-node-tts' }
            }
          ],
          outputs: []
        }
      ],
      edges: []
    };
    let strictMigrationError: unknown;
    try {
      migrateWorkflowToCurrent(rawWorkflowWithFutureTts);
    } catch (error) {
      strictMigrationError = error;
    }
    expect(strictMigrationError).toBeInstanceOf(ZodError);
    expect(strictMigrationError instanceof ZodError ? strictMigrationError.issues : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'invalid_value',
          path: ['chatConfig', 'ttsConfig', 'type']
        })
      ])
    );

    const migratedRead = migrateWorkflowToCurrent(
      normalizeStoredWorkflowTtsForRead(rawWorkflowWithFutureTts)
    );
    expect(migratedRead.chatConfig.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-node-tts'
    });
  });

  it('handles AppTemplateUserGuide and AppTemplate read-wide vs write-strict boundaries', () => {
    expect(AppTemplateUserGuideSchema.parse({ type: 'markdown', content: '# Hi' }).type).toBe(
      'markdown'
    );
    expect(AppTemplateUserGuideSchema.safeParse({ type: 'video' }).success).toBe(false);
    expect(isKnownAppTemplateUserGuideType('markdown')).toBe(true);
    expect(isKnownAppTemplateUserGuideType('link')).toBe(true);
    expect(isKnownAppTemplateUserGuideType(UNKNOWN_ENUM_VALUE)).toBe(false);

    // 缺失 type 的历史空对象 `{}` 不能通过 ReadSchema，在统一 OptionalReadSchema 中降级为 undefined。
    expect(AppTemplateUserGuideReadSchema.safeParse({}).success).toBe(false);
    expect(AppTemplateUserGuideOptionalReadSchema.parse({})).toBeUndefined();
    expect(AppTemplateUserGuideOptionalReadSchema.parse(null)).toBeUndefined();
    expect(
      AppTemplateUserGuideOptionalReadSchema.parse({
        type: 'video',
        content: null,
        link: 'https://example.com/guide'
      })
    ).toEqual({
      type: UNKNOWN_ENUM_VALUE,
      content: undefined,
      link: 'https://example.com/guide'
    });
    expect(
      AppTemplateUserGuideReadSchema.parse({ type: 'video', link: 'https://example.com/guide' })
    ).toEqual({
      type: UNKNOWN_ENUM_VALUE,
      link: 'https://example.com/guide'
    });

    const rawTemplateWithUnknowns = {
      templateId: 'tpl-future',
      name: 'Future Template',
      intro: 'Future intro',
      avatar: '/avatar.png',
      tags: ['agent'],
      type: 'future_app_type',
      isActive: true,
      promoteTags: ['wecom', 'future_tag'],
      hideTags: ['future_hide'],
      userGuide: { type: 'video', link: 'https://example.com/v' },
      workflow: { nodes: [], edges: [] }
    };
    expect(AppTemplateStorageSchema.safeParse(rawTemplateWithUnknowns).success).toBe(false);
    const parsedReadTemplate = AppTemplateSchema.parse(rawTemplateWithUnknowns);
    expect(parsedReadTemplate.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedReadTemplate.userGuide).toEqual({
      type: UNKNOWN_ENUM_VALUE,
      link: 'https://example.com/v'
    });
    expect(parsedReadTemplate.promoteTags).toEqual(['wecom']);
    expect(parsedReadTemplate.hideTags).toEqual([]);
  });

  it('degrades unknown ReferencedApp type on read while keeping dataset searchMode and AppResource strict', () => {
    const referenced = ReferencedAppSchema.parse({
      _id: '64a000000000000000000001',
      tmbId: '64a000000000000000000002',
      avatar: '/a.png',
      intro: 'desc',
      name: 'Future Ref',
      type: 'future_app_type',
      updateTime: new Date('2026-01-01T00:00:00Z')
    });
    expect(referenced.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(referenced.name).toBe('Future Ref');

    expect(
      AppDatasetSearchParamsTypeSchema.safeParse({
        datasets: [],
        similarity: 0.5,
        limit: 1500,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }).success
    ).toBe(true);
    expect(
      AppDatasetSearchParamsTypeSchema.safeParse({
        datasets: [],
        similarity: 0.5,
        limit: 1500,
        searchMode: 'future_mode',
        usingReRank: false
      }).success
    ).toBe(false);

    expect(AppResourceTypeSchema.safeParse('dataset').success).toBe(true);
    expect(AppResourceTypeSchema.safeParse('future_resource').success).toBe(false);
    expect(AppResourceSchema.safeParse({ type: 'future_resource', id: '1' }).success).toBe(false);
  });
});
