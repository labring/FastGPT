import { describe, expect, it } from 'vitest';
import {
  migrateWorkflowForEditor,
  migrateWorkflowToCurrent
} from '../../../../common/workflow/migration';
import { AppTypeEnum } from '../../../../core/app/constants';
import { AgentToolInputModeEnum } from '../../../../core/app/tool/constants';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '../../../../core/workflow/constants';
import {
  WorkflowCheckIssueCodeEnum,
  WorkflowDiagnosticCodeEnum
} from '../../../../core/workflow/diagnostic/constants';
import {
  WorkflowIssueCode,
  WorkflowIssueCodeSchema
} from '../../../../core/workflow/editor/issueCode';
import {
  LegacyFlowNodeInputItemSchema,
  LegacyStoreNodeItemSchema
} from '../../../../core/workflow/migration/legacy/schema';
import { CanonicalAgentToolInputConfigSchema } from '../../../../core/workflow/migration/schema';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '../../../../core/workflow/node/constant';
import {
  AiChatQuoteRoleSchema,
  DEFAULT_AI_CHAT_QUOTE_ROLE,
  parseAiChatQuoteRole,
  resolveAiChatQuoteRole
} from '../../../../core/workflow/template/system/aiChat/type';
import {
  FormInputConfigItemSchema,
  UserInputFormItemSchema
} from '../../../../core/workflow/template/system/interactive/type';
import { NodeInputAutomationMetaSchema } from '../../../../core/workflow/template/type';
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  WorkflowDocumentSchema
} from '../../../../core/workflow/type/document';
import { RuntimeEdgeItemTypeSchema } from '../../../../core/workflow/type/edge';
import {
  CustomFieldConfigTypeSchema,
  FlowNodeInputItemTypeSchema,
  FlowNodeOutputItemTypeSchema,
  InputConfigInputTypeEnum,
  InputConfigInputTypeSchema
} from '../../../../core/workflow/type/io';
import {
  FlowNodeItemSchema,
  NodeTemplateListItemTypeSchema,
  StoreNodeItemTypeSchema,
  WorkflowCheckIssueLevelSchema,
  WorkflowCheckIssueSchema
} from '../../../../core/workflow/type/node';
import { CreateAppBodySchema } from '../../../../openapi/core/app/common/api';
import { PublishAppBodySchema } from '../../../../openapi/core/app/version/api';

const baseInput = {
  key: NodeInputKeyEnum.userChatInput,
  label: 'Question',
  renderTypeList: [FlowNodeInputTypeEnum.reference],
  valueType: WorkflowIOValueTypeEnum.string
};

const baseOutput = {
  id: 'out-1',
  key: NodeOutputKeyEnum.answerText,
  type: FlowNodeOutputTypeEnum.static,
  valueType: WorkflowIOValueTypeEnum.string
};

const baseStoreNode = {
  nodeId: 'node-1',
  name: 'Chat Node',
  flowNodeType: FlowNodeTypeEnum.chatNode,
  inputs: [baseInput],
  outputs: [baseOutput]
};

describe('workflow IO enum boundaries', () => {
  it('enforces strict timeGranularity on canonical IO while keeping interactive read fallback', () => {
    expect(
      FlowNodeInputItemTypeSchema.parse({ ...baseInput, timeGranularity: 'minute' }).timeGranularity
    ).toBe('minute');
    expect(Object.hasOwn(FlowNodeInputItemTypeSchema.parse(baseInput), 'timeGranularity')).toBe(
      false
    );
    expect(
      FlowNodeInputItemTypeSchema.safeParse({ ...baseInput, timeGranularity: 'millisecond' })
        .success
    ).toBe(false);
    expect(
      FlowNodeInputItemTypeSchema.safeParse({ ...baseInput, timeGranularity: 123 }).success
    ).toBe(false);

    // Persisted interactive card display form keeps optionalFallbackEnum degradation.
    expect(
      UserInputFormItemSchema.parse({
        type: FlowNodeInputTypeEnum.timePointSelect,
        key: 'startAt',
        label: 'Start At',
        required: false,
        timeGranularity: 'future_unit'
      }).timeGranularity
    ).toBeUndefined();
    expect(
      UserInputFormItemSchema.parse({
        type: FlowNodeInputTypeEnum.timePointSelect,
        key: 'startAt',
        label: 'Start At',
        required: false,
        timeGranularity: 123
      }).timeGranularity
    ).toBeUndefined();
  });

  it('strictly rejects unknown IO valueType, renderTypeList, selectedType, output type, and inputConfig type', () => {
    expect(
      FlowNodeInputItemTypeSchema.safeParse({ ...baseInput, valueType: 'futureType' }).success
    ).toBe(false);
    expect(
      CustomFieldConfigTypeSchema.safeParse({ selectValueTypeList: ['futureType'] }).success
    ).toBe(false);
    expect(
      FlowNodeInputItemTypeSchema.safeParse({ ...baseInput, selectedType: 'futureWidget' }).success
    ).toBe(false);
    expect(
      FlowNodeInputItemTypeSchema.safeParse({
        ...baseInput,
        renderTypeList: ['futureWidget']
      }).success
    ).toBe(false);
    expect(
      FlowNodeOutputItemTypeSchema.safeParse({ ...baseOutput, type: 'futureOutputType' }).success
    ).toBe(false);
    expect(
      FlowNodeOutputItemTypeSchema.safeParse({ ...baseOutput, valueType: 'futureType' }).success
    ).toBe(false);
    expect(InputConfigInputTypeSchema.safeParse('futureControl').success).toBe(false);
    expect(InputConfigInputTypeSchema.parse('secret')).toBe(InputConfigInputTypeEnum.secret);

    // Custom non-enum keys remain accepted via .or(z.string()).
    expect(FlowNodeInputItemTypeSchema.parse({ ...baseInput, key: 'custom_var' }).key).toBe(
      'custom_var'
    );
    expect(FlowNodeOutputItemTypeSchema.parse({ ...baseOutput, key: 'custom_out' }).key).toBe(
      'custom_out'
    );

    // Shared IO write schemas in interactive form items stay strict.
    expect(
      FormInputConfigItemSchema.safeParse({
        type: 'futureControl',
        key: 'k',
        label: 'L',
        required: true,
        valueType: WorkflowIOValueTypeEnum.string
      }).success
    ).toBe(false);
    expect(
      FormInputConfigItemSchema.safeParse({
        type: FlowNodeInputTypeEnum.input,
        key: 'k',
        label: 'L',
        required: true,
        valueType: 'futureType'
      }).success
    ).toBe(false);
  });
});

describe('workflow node enum boundaries', () => {
  it('enforces strict colorSchema on canonical node contracts while keeping omitted keys absent', () => {
    expect(
      StoreNodeItemTypeSchema.parse({ ...baseStoreNode, colorSchema: 'blue' }).colorSchema
    ).toBe('blue');
    expect(Object.hasOwn(StoreNodeItemTypeSchema.parse(baseStoreNode), 'colorSchema')).toBe(false);
    expect(
      StoreNodeItemTypeSchema.safeParse({ ...baseStoreNode, colorSchema: 'futureNeon' }).success
    ).toBe(false);
    expect(StoreNodeItemTypeSchema.safeParse({ ...baseStoreNode, colorSchema: 42 }).success).toBe(
      false
    );
  });

  it('strictly rejects unknown flowNodeType, check issue level/code/nodeType, and debugResult status', () => {
    expect(
      StoreNodeItemTypeSchema.safeParse({ ...baseStoreNode, flowNodeType: 'futureNode' }).success
    ).toBe(false);
    expect(
      NodeTemplateListItemTypeSchema.safeParse({
        id: 'tpl-1',
        name: 'Tpl',
        flowNodeType: 'futureNode'
      }).success
    ).toBe(false);
    expect(WorkflowCheckIssueLevelSchema.parse('warning')).toBe('warning');
    expect(WorkflowCheckIssueLevelSchema.safeParse('info').success).toBe(false);
    expect(
      WorkflowCheckIssueSchema.safeParse({
        nodeId: 'node-1',
        nodeType: 'futureNode',
        level: 'error',
        code: WorkflowDiagnosticCodeEnum.nodeNotFound
      }).success
    ).toBe(false);
    expect(
      WorkflowCheckIssueSchema.safeParse({
        nodeId: 'node-1',
        level: 'error',
        code: 'UNREGISTERED_CODE'
      }).success
    ).toBe(false);
    expect(
      WorkflowCheckIssueSchema.parse({
        nodeId: 'node-1',
        nodeType: FlowNodeTypeEnum.chatNode,
        level: 'error',
        code: WorkflowCheckIssueCodeEnum.invalidReference
      }).code
    ).toBe(WorkflowCheckIssueCodeEnum.invalidReference);

    expect(
      FlowNodeItemSchema.parse({
        ...baseStoreNode,
        id: 'tpl-chat',
        debugResult: { status: 'success' }
      }).debugResult?.status
    ).toBe('success');
    expect(
      FlowNodeItemSchema.safeParse({
        ...baseStoreNode,
        id: 'tpl-chat',
        debugResult: { status: 'paused' }
      }).success
    ).toBe(false);
  });
});

describe('workflow colorSchema & timeGranularity read/write/CLI boundary separation', () => {
  const buildWorkflowPayload = ({
    colorSchema = 'blue',
    inputTimeGranularity = 'minute',
    variableTimeGranularity = 'hour'
  }: {
    colorSchema?: unknown;
    inputTimeGranularity?: unknown;
    variableTimeGranularity?: unknown;
  } = {}) => ({
    nodes: [
      {
        ...baseStoreNode,
        colorSchema,
        inputs: [{ ...baseInput, timeGranularity: inputTimeGranularity }]
      }
    ],
    edges: [],
    chatConfig: {
      variables: [
        {
          id: 'var-1',
          key: 'scheduleAt',
          label: 'Schedule At',
          description: '',
          type: VariableInputEnum.timePointSelect,
          valueType: WorkflowIOValueTypeEnum.string,
          timeGranularity: variableTimeGranularity
        }
      ]
    }
  });

  const buildCliDocument = (payload: ReturnType<typeof buildWorkflowPayload>) => ({
    schemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    app: { name: 'Demo App' },
    nodes: payload.nodes,
    executionEdges: [],
    chatConfig: payload.chatConfig
  });

  it('preserves valid colorSchema and timeGranularity across write API, CLI document, and legacy migration', () => {
    const valid = buildWorkflowPayload();

    expect(PublishAppBodySchema.safeParse(valid).success).toBe(true);
    expect(
      CreateAppBodySchema.safeParse({
        name: 'Demo App',
        type: AppTypeEnum.workflow,
        ...valid
      }).success
    ).toBe(true);
    expect(WorkflowDocumentSchema.safeParse(buildCliDocument(valid)).success).toBe(true);

    for (const migrate of [migrateWorkflowToCurrent, migrateWorkflowForEditor]) {
      const migrated = migrate(valid);
      expect(migrated.nodes[0].colorSchema).toBe('blue');
      expect(migrated.nodes[0].inputs[0].timeGranularity).toBe('minute');
      expect(migrated.chatConfig.variables?.[0].timeGranularity).toBe('hour');
    }
  });

  it.each([
    {
      label: 'unknown string colorSchema',
      override: { colorSchema: 'futureNeon' },
      expectColorCleared: true,
      expectInputGranularityCleared: false,
      expectVarGranularityCleared: false
    },
    {
      label: 'unknown string input timeGranularity',
      override: { inputTimeGranularity: 'millisecond' },
      expectColorCleared: false,
      expectInputGranularityCleared: true,
      expectVarGranularityCleared: false
    },
    {
      label: 'non-string input timeGranularity',
      override: { inputTimeGranularity: 123 },
      expectColorCleared: false,
      expectInputGranularityCleared: true,
      expectVarGranularityCleared: false
    },
    {
      label: 'unknown string chatConfig variable timeGranularity',
      override: { variableTimeGranularity: 'millisecond' },
      expectColorCleared: false,
      expectInputGranularityCleared: false,
      expectVarGranularityCleared: true
    },
    {
      label: 'non-string chatConfig variable timeGranularity',
      override: { variableTimeGranularity: 123 },
      expectColorCleared: false,
      expectInputGranularityCleared: false,
      expectVarGranularityCleared: true
    },
    {
      label: 'combined unknown colorSchema and timeGranularity',
      override: {
        colorSchema: 'futureNeon',
        inputTimeGranularity: 'millisecond',
        variableTimeGranularity: 123
      },
      expectColorCleared: true,
      expectInputGranularityCleared: true,
      expectVarGranularityCleared: true
    }
  ])(
    'strictly rejects $label on publish/create/CLI while cleaning it in legacy migration',
    ({
      override,
      expectColorCleared,
      expectInputGranularityCleared,
      expectVarGranularityCleared
    }) => {
      const payload = buildWorkflowPayload(override);

      // Write APIs and CLI document contract must fail closed (prevent silent loss on save/edit).
      expect(PublishAppBodySchema.safeParse(payload).success).toBe(false);
      expect(
        CreateAppBodySchema.safeParse({
          name: 'Demo App',
          type: AppTypeEnum.workflow,
          ...payload
        }).success
      ).toBe(false);
      expect(WorkflowDocumentSchema.safeParse(buildCliDocument(payload)).success).toBe(false);

      // Legacy persistence read migration cleans unknown values before entering canonical schemas.
      for (const migrate of [migrateWorkflowToCurrent, migrateWorkflowForEditor]) {
        const migrated = migrate(payload);
        const node = migrated.nodes[0];
        const input = node.inputs[0];
        const variable = migrated.chatConfig.variables?.[0];

        expect(node.colorSchema).toBe(expectColorCleared ? undefined : 'blue');
        expect(Object.hasOwn(node, 'colorSchema')).toBe(!expectColorCleared);
        expect(input.timeGranularity).toBe(expectInputGranularityCleared ? undefined : 'minute');
        expect(Object.hasOwn(input, 'timeGranularity')).toBe(!expectInputGranularityCleared);
        expect(variable?.timeGranularity).toBe(expectVarGranularityCleared ? undefined : 'hour');
        expect(Object.hasOwn(variable ?? {}, 'timeGranularity')).toBe(!expectVarGranularityCleared);
      }
    }
  );

  it('cleans invalid timeGranularity from legacy userGuide variables while keeping valid granularity and explicit chatConfig.variables priority', () => {
    const legacyUserGuideVariables = [
      {
        id: 'var-valid',
        key: 'validTime',
        label: 'Valid Time',
        description: '',
        type: VariableInputEnum.timePointSelect,
        valueType: WorkflowIOValueTypeEnum.string,
        timeGranularity: 'minute'
      },
      {
        id: 'var-null',
        key: 'nullTime',
        label: 'Null Time',
        description: '',
        type: VariableInputEnum.timePointSelect,
        valueType: WorkflowIOValueTypeEnum.string,
        timeGranularity: null
      },
      {
        id: 'var-num',
        key: 'numTime',
        label: 'Num Time',
        description: '',
        type: VariableInputEnum.timePointSelect,
        valueType: WorkflowIOValueTypeEnum.string,
        timeGranularity: 123
      },
      {
        id: 'var-unknown',
        key: 'unknownTime',
        label: 'Unknown Time',
        description: '',
        type: VariableInputEnum.timePointSelect,
        valueType: WorkflowIOValueTypeEnum.string,
        timeGranularity: 'millisecond'
      }
    ];

    const legacyUserGuideNode = {
      nodeId: 'user-guide-1',
      name: 'System Config',
      flowNodeType: 'userGuide',
      inputs: [
        {
          key: NodeInputKeyEnum.variables,
          label: 'Variables',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: legacyUserGuideVariables
        }
      ],
      outputs: []
    };

    // 1. chatConfig.variables 缺失时，从旧 userGuide 节点提取变量并清理非法 timeGranularity，保留变量本身与合法粒度。
    for (const migrate of [migrateWorkflowToCurrent, migrateWorkflowForEditor]) {
      const migrated = migrate({
        nodes: [legacyUserGuideNode, baseStoreNode],
        edges: [],
        chatConfig: {}
      });
      const vars = migrated.chatConfig.variables ?? [];
      expect(vars).toHaveLength(4);
      expect(vars.map((item) => item.key)).toEqual([
        'validTime',
        'nullTime',
        'numTime',
        'unknownTime'
      ]);
      expect(vars[0].timeGranularity).toBe('minute');
      for (const cleaned of vars.slice(1)) {
        expect(cleaned.timeGranularity).toBeUndefined();
        expect(Object.hasOwn(cleaned, 'timeGranularity')).toBe(false);
      }
    }

    // 2. 显式 chatConfig.variables: [] 优先保留，不被旧 userGuide 节点覆盖。
    for (const migrate of [migrateWorkflowToCurrent, migrateWorkflowForEditor]) {
      const migrated = migrate({
        nodes: [legacyUserGuideNode, baseStoreNode],
        edges: [],
        chatConfig: { variables: [] }
      });
      expect(migrated.chatConfig.variables).toEqual([]);
    }
  });
});

describe('workflow edge, issueCode, migration, template, and aiChat enum boundaries', () => {
  it('enforces strict RuntimeEdgeItemTypeSchema status', () => {
    const baseEdge = {
      source: 'n1',
      sourceHandle: 'n1-source-right',
      target: 'n2',
      targetHandle: 'n2-target-left'
    };
    expect(RuntimeEdgeItemTypeSchema.parse({ ...baseEdge, status: 'active' }).status).toBe(
      'active'
    );
    expect(RuntimeEdgeItemTypeSchema.safeParse({ ...baseEdge, status: 'paused' }).success).toBe(
      false
    );
  });

  it('enforces strict WorkflowIssueCodeSchema', () => {
    expect(WorkflowIssueCodeSchema.parse(WorkflowIssueCode.invalidReferenceType)).toBe(
      'invalid_reference_type'
    );
    expect(WorkflowIssueCodeSchema.safeParse('tool_inactive').success).toBe(false);
    expect(WorkflowIssueCodeSchema.safeParse('unknown_issue').success).toBe(false);
  });

  it('enforces strict migration legacy and canonical enum boundaries', () => {
    expect(
      LegacyFlowNodeInputItemSchema.safeParse({
        ...baseInput,
        renderTypeList: ['futureWidget']
      }).success
    ).toBe(false);
    expect(
      LegacyStoreNodeItemSchema.parse({
        ...baseStoreNode,
        flowNodeType: 'userGuide'
      }).flowNodeType
    ).toBe('userGuide');
    expect(
      LegacyStoreNodeItemSchema.safeParse({
        ...baseStoreNode,
        flowNodeType: 'lafModule'
      }).success
    ).toBe(false);
    expect(
      CanonicalAgentToolInputConfigSchema.parse({
        key: 'query',
        mode: AgentToolInputModeEnum.manual
      }).mode
    ).toBe(AgentToolInputModeEnum.manual);
    expect(
      CanonicalAgentToolInputConfigSchema.safeParse({
        key: 'query',
        mode: 'auto'
      }).success
    ).toBe(false);
  });

  it('enforces strict NodeInputAutomationMetaSchema enum fields', () => {
    expect(
      NodeInputAutomationMetaSchema.parse({
        defaultPolicy: 'remoteValidated',
        resourceKind: 'dataset',
        inputModes: ['literal', 'reference']
      })
    ).toEqual({
      defaultPolicy: 'remoteValidated',
      resourceKind: 'dataset',
      inputModes: ['literal', 'reference']
    });
    expect(NodeInputAutomationMetaSchema.safeParse({ defaultPolicy: 'auto' }).success).toBe(false);
    expect(NodeInputAutomationMetaSchema.safeParse({ resourceKind: 'unknown' }).success).toBe(
      false
    );
    expect(NodeInputAutomationMetaSchema.safeParse({ inputModes: ['unknown'] }).success).toBe(
      false
    );
  });

  it('enforces strict AiChatQuoteRoleSchema so parse/resolve fallback semantics remain intact', () => {
    expect(AiChatQuoteRoleSchema.parse('system')).toBe('system');
    expect(AiChatQuoteRoleSchema.safeParse('assistant').success).toBe(false);
    expect(parseAiChatQuoteRole('user')).toBe('user');
    expect(parseAiChatQuoteRole('assistant')).toBeUndefined();
    expect(resolveAiChatQuoteRole('assistant')).toBe(DEFAULT_AI_CHAT_QUOTE_ROLE);
    expect(resolveAiChatQuoteRole(undefined)).toBe(DEFAULT_AI_CHAT_QUOTE_ROLE);
  });
});
