import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { AppTemplateSchemaType } from '@fastgpt/global/core/app/type';
import { UserTagsEnum } from '@fastgpt/global/support/user/type';
import {
  buildTemplateSubmitPayload,
  resolveTemplateExperienceUrlPatch
} from '@/pageComponents/admin/templates/app/components/ItemConfigModal';

describe('resolveTemplateExperienceUrlPatch', () => {
  it.each([
    [
      'create empty -> omit',
      { isEdit: false, inputExperienceUrl: '  ' },
      { valid: true, include: false }
    ],
    [
      'create valid -> trim & include',
      { isEdit: false, inputExperienceUrl: ' https://demo.example.com/a ' },
      { valid: true, include: true, value: 'https://demo.example.com/a' }
    ],
    [
      'create invalid -> reject',
      { isEdit: false, inputExperienceUrl: 'javascript:alert(1)' },
      { valid: false }
    ],
    [
      'edit unchanged inherited url -> omit',
      {
        isEdit: true,
        initialExperienceUrl: 'https://plugin-v1.example.com',
        inputExperienceUrl: '  https://plugin-v1.example.com  '
      },
      { valid: true, include: false }
    ],
    [
      'edit unchanged legacy invalid url -> omit without blocking',
      {
        isEdit: true,
        initialExperienceUrl: 'demo.fastgpt.io',
        inputExperienceUrl: 'demo.fastgpt.io'
      },
      { valid: true, include: false }
    ],
    [
      'edit changed to valid url -> include',
      {
        isEdit: true,
        initialExperienceUrl: 'https://plugin-v1.example.com',
        inputExperienceUrl: 'https://custom.example.com'
      },
      { valid: true, include: true, value: 'https://custom.example.com' }
    ],
    [
      'edit changed to invalid url -> reject',
      {
        isEdit: true,
        initialExperienceUrl: 'https://plugin-v1.example.com',
        inputExperienceUrl: 'ftp://a.com'
      },
      { valid: false }
    ],
    [
      'edit explicitly cleared -> send empty string',
      {
        isEdit: true,
        initialExperienceUrl: 'https://plugin-v1.example.com',
        inputExperienceUrl: ' '
      },
      { valid: true, include: true, value: '' }
    ]
  ])('%s', (_label, input, expected) => {
    expect(resolveTemplateExperienceUrlPatch(input)).toEqual(expected);
  });
});

describe('buildTemplateSubmitPayload incremental update & unknown field preservation', () => {
  const workflowWithStart = {
    nodes: [
      {
        nodeId: 'start-1',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        name: 'Start',
        inputs: [],
        outputs: []
      }
    ],
    edges: []
  };

  const makeTemplate = (overrides: Partial<AppTemplateSchemaType> = {}): AppTemplateSchemaType => ({
    templateId: 'commercial-tpl-1',
    name: 'Original Name',
    intro: 'Original Intro',
    avatar: '/avatar.png',
    author: 'Team',
    tags: ['writing'],
    type: AppTypeEnum.workflow,
    isActive: true,
    isPromoted: false,
    promoteTags: [UserTagsEnum.wecom],
    hideTags: [],
    recommendText: '',
    experienceUrl: 'https://demo.example.com',
    userGuide: {
      type: UNKNOWN_ENUM_VALUE,
      link: 'https://example.com/video-guide'
    },
    workflow: workflowWithStart,
    ...overrides
  });

  it('omits unchanged unknown type, workflow, video userGuide, and tags when only renaming a commercial template', () => {
    const defaultForm = makeTemplate({ type: UNKNOWN_ENUM_VALUE });
    const initialWorkflowStr = JSON.stringify(defaultForm.workflow, null, 2);

    const result = buildTemplateSubmitPayload({
      isEdit: true,
      isPluginSystemTemplate: false,
      defaultForm,
      data: {
        ...defaultForm,
        name: 'Renamed Commercial Template'
      },
      initialWorkflowStr,
      workflowStr: initialWorkflowStr
    });

    expect(result).toEqual({
      ok: true,
      mode: 'update',
      body: {
        templateId: 'commercial-tpl-1',
        name: 'Renamed Commercial Template'
      }
    });
    if (result.ok && result.mode === 'update') {
      expect(Object.hasOwn(result.body, 'type')).toBe(false);
      expect(Object.hasOwn(result.body, 'workflow')).toBe(false);
      expect(Object.hasOwn(result.body, 'userGuide')).toBe(false);
      expect(Object.hasOwn(result.body, 'promoteTags')).toBe(false);
      expect(Object.hasOwn(result.body, 'hideTags')).toBe(false);
      expect(Object.hasOwn(result.body, 'experienceUrl')).toBe(false);
    }
  });

  it('keeps unknown userGuide untouched on known-type template rename and rejects workflow replacement on unknown-type template', () => {
    const knownTypeForm = makeTemplate({ type: AppTypeEnum.workflow });
    const initialWorkflowStr = JSON.stringify(knownTypeForm.workflow, null, 2);

    const renameKnown = buildTemplateSubmitPayload({
      isEdit: true,
      isPluginSystemTemplate: false,
      defaultForm: knownTypeForm,
      data: { ...knownTypeForm, name: 'Renamed Known Type' },
      initialWorkflowStr,
      workflowStr: initialWorkflowStr
    });
    expect(renameKnown).toEqual({
      ok: true,
      mode: 'update',
      body: {
        templateId: 'commercial-tpl-1',
        name: 'Renamed Known Type'
      }
    });

    // 原始类型为 unknown 的模板试图替换 workflow 时，即使 workflow 含 workflowStart 也必须拒绝。
    const unknownTypeForm = makeTemplate({ type: UNKNOWN_ENUM_VALUE });
    const modifiedWorkflowStr = JSON.stringify(
      { ...workflowWithStart, chatConfig: { welcomeText: 'edited' } },
      null,
      2
    );
    expect(
      buildTemplateSubmitPayload({
        isEdit: true,
        isPluginSystemTemplate: false,
        defaultForm: unknownTypeForm,
        data: unknownTypeForm,
        initialWorkflowStr,
        workflowStr: modifiedWorkflowStr
      })
    ).toEqual({
      ok: false,
      errorKey: 'admin:app_type_not_recognized'
    });
  });

  it('includes userGuide only when explicitly switched to a known guide type', () => {
    const defaultForm = makeTemplate({ type: AppTypeEnum.workflow });
    const initialWorkflowStr = JSON.stringify(defaultForm.workflow, null, 2);

    const updatedGuide = buildTemplateSubmitPayload({
      isEdit: true,
      isPluginSystemTemplate: false,
      defaultForm,
      data: {
        ...defaultForm,
        userGuide: {
          type: 'link',
          content: '',
          link: 'https://docs.example.com/guide'
        }
      },
      initialWorkflowStr,
      workflowStr: initialWorkflowStr
    });

    expect(updatedGuide).toEqual({
      ok: true,
      mode: 'update',
      body: {
        templateId: 'commercial-tpl-1',
        userGuide: {
          type: 'link',
          content: '',
          link: 'https://docs.example.com/guide'
        }
      }
    });
  });
});
