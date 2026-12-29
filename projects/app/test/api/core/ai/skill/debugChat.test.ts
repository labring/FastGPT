import * as debugChatApi from '@/pages/api/core/ai/skill/debugChat';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import * as responseModule from '@fastgpt/service/common/response';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createAIModel } from '@test/utils/aiModelFixture';
import { getSandboxInstanceCollection } from '@test/utils/sandboxInstanceFixture';
import { buildDebugRuntimeNodes } from '@fastgpt/service/core/ai/skill/debugChat';
import { getEditDebugSandboxId } from '@fastgpt/service/core/ai/skill/edit/config';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getUser } from '@test/datas/users';
import { setModelTestMap, setModelTestSnapshot } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const debugChatMocks = vi.hoisted(() => ({
  dispatchWorkFlow: vi.fn(),
  preChatRound: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  updateInteractiveChat: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  responseWrite: vi.fn(),
  flushResume: vi.fn(),
  writeStreamError: vi.fn(),
  createWorkflowStreamResponseContext: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: debugChatMocks.dispatchWorkFlow
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: debugChatMocks.preChatRound
}));

vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: debugChatMocks.finalizeChatRound,
  failChatRound: debugChatMocks.failChatRound,
  updateInteractiveChat: debugChatMocks.updateInteractiveChat
}));

vi.mock('@fastgpt/service/support/user/team/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/team/utils')>()),
  getRunningUserInfoByTmbId: debugChatMocks.getRunningUserInfoByTmbId
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/context/streamResponse', () => ({
  createWorkflowStreamResponseContext: debugChatMocks.createWorkflowStreamResponseContext
}));

// ── Constants mirrored from the implementation ──
const START_NODE_ID = 'skill-debug-start';
const AGENT_NODE_ID = 'skill-debug-agent';

// ═══════════════════════════════════════════════
// describe: buildDebugRuntimeNodes
// ═══════════════════════════════════════════════
describe('buildDebugRuntimeNodes', () => {
  const SKILL_ID = '507f1f77bcf86cd799439011';
  const MODEL_ID = '507f1f77bcf86cd799439012';
  const SYSTEM_PROMPT = 'You are a helpful assistant.';

  it('should return exactly two nodes and one edge', () => {
    const { runtimeNodes, runtimeEdges } = buildDebugRuntimeNodes({
      skillId: SKILL_ID,
      modelId: MODEL_ID,
      systemPrompt: SYSTEM_PROMPT
    });
    expect(runtimeNodes).toHaveLength(2);
    expect(runtimeEdges).toHaveLength(1);
  });

  // ── Start node ──────────────────────────────
  describe('start node (workflowStart)', () => {
    it('should be the first node with correct type and isEntry=true', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const startNode = runtimeNodes[0];

      expect(startNode.nodeId).toBe(START_NODE_ID);
      expect(startNode.flowNodeType).toBe(FlowNodeTypeEnum.workflowStart);
      expect(startNode.isEntry).toBe(true);
      expect(startNode.showStatus).toBe(false);
    });

    it('should have exactly one userChatInput input with empty default value', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const startNode = runtimeNodes[0];

      expect(startNode.inputs).toHaveLength(1);
      const input = startNode.inputs[0];
      expect(input.key).toBe(NodeInputKeyEnum.userChatInput);
      expect(input.valueType).toBe(WorkflowIOValueTypeEnum.string);
      expect(input.required).toBe(true);
      expect(input.value).toBe('');
    });

    it('should declare userChatInput and userFiles outputs', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const startNode = runtimeNodes[0];

      expect(startNode.outputs).toHaveLength(2);
      const output = startNode.outputs.find((o) => o.key === NodeOutputKeyEnum.userChatInput)!;
      expect(output.key).toBe(NodeOutputKeyEnum.userChatInput);
      expect(output.id).toBe(NodeOutputKeyEnum.userChatInput);
      expect(output.type).toBe(FlowNodeOutputTypeEnum.static);
      expect(output.valueType).toBe(WorkflowIOValueTypeEnum.string);
      expect(startNode.outputs.find((o) => o.key === NodeOutputKeyEnum.userFiles)?.valueType).toBe(
        WorkflowIOValueTypeEnum.arrayString
      );
    });
  });

  // ── Agent node ──────────────────────────────
  describe('agent node', () => {
    it('should have correct type and isEntry=false with showStatus=true', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      expect(agentNode.nodeId).toBe(AGENT_NODE_ID);
      expect(agentNode.flowNodeType).toBe(FlowNodeTypeEnum.agent);
      expect(agentNode.isEntry).toBe(false);
      expect(agentNode.showStatus).toBe(true);
    });

    it('userChatInput input should reference start node output', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const userInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.userChatInput);
      expect(userInput).toBeDefined();
      // Reference format: [nodeId, outputKey]
      expect(userInput!.value).toEqual([START_NODE_ID, NodeOutputKeyEnum.userChatInput]);
      expect(userInput!.renderTypeList).toContain(FlowNodeInputTypeEnum.reference);
    });

    it('fileUrlList input should reference start node userFiles output', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const fileInput = runtimeNodes[1].inputs.find((i) => i.key === NodeInputKeyEnum.fileUrlList);
      expect(fileInput).toMatchObject({
        value: [START_NODE_ID, NodeOutputKeyEnum.userFiles],
        renderTypeList: expect.arrayContaining([FlowNodeInputTypeEnum.reference])
      });
    });

    it('aiModelId input should carry the provided model ID', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const modelInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.aiModelId);
      expect(modelInput).toBeDefined();
      expect(modelInput!.value).toBe(MODEL_ID);
      expect(modelInput!.valueType).toBe(WorkflowIOValueTypeEnum.string);
      expect(modelInput!.required).toBe(true);
    });

    it('aiSystemPrompt input should carry the provided system prompt', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const promptInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.aiSystemPrompt);
      expect(promptInput).toBeDefined();
      expect(promptInput!.value).toBe(SYSTEM_PROMPT);
      expect(promptInput!.valueType).toBe(WorkflowIOValueTypeEnum.string);
    });

    it('should enable vision preview for uploaded images', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const visionInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.aiChatVision);

      expect(visionInput).toMatchObject({
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        valueType: WorkflowIOValueTypeEnum.boolean,
        value: true
      });
    });

    it('editSkillId input should contain exactly the given skillId', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const editSkillInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.editSkillId);
      expect(editSkillInput).toBeDefined();
      expect(editSkillInput!.value).toBe(SKILL_ID);
      expect(editSkillInput!.valueType).toBe(WorkflowIOValueTypeEnum.string);
      expect(editSkillInput!.renderTypeList).toContain(FlowNodeInputTypeEnum.hidden);
    });

    it('should not pass session skills or edit debug boolean', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      expect(agentNode.inputs.some((i) => i.key === NodeInputKeyEnum.skills)).toBe(false);
      expect(agentNode.inputs.some((i) => i.key === 'useEditDebugSandbox')).toBe(false);
    });

    it('should have an answerText output with static type', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      expect(agentNode.outputs).toHaveLength(1);
      const output = agentNode.outputs[0];
      expect(output.key).toBe(NodeOutputKeyEnum.answerText);
      expect(output.id).toBe(NodeOutputKeyEnum.answerText);
      expect(output.type).toBe(FlowNodeOutputTypeEnum.static);
      expect(output.valueType).toBe(WorkflowIOValueTypeEnum.string);
    });
  });

  // ── Edge ────────────────────────────────────
  describe('edge (start -> agent)', () => {
    it('should connect start to agent with waiting status', () => {
      const { runtimeEdges } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const edge = runtimeEdges[0];

      expect(edge.source).toBe(START_NODE_ID);
      expect(edge.target).toBe(AGENT_NODE_ID);
      expect(edge.status).toBe('waiting');
    });

    it('should use correct handle IDs', () => {
      const { runtimeEdges } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const edge = runtimeEdges[0];

      expect(edge.sourceHandle).toBe(
        getHandleId({ nodeId: START_NODE_ID, type: 'source', key: 'right' })
      );
      expect(edge.targetHandle).toBe(
        getHandleId({ nodeId: AGENT_NODE_ID, type: 'target', key: 'left' })
      );
    });
  });

  // ── Dynamic input injection ─────────────────
  describe('dynamic value injection', () => {
    it('should inject different edit skill ids correctly', () => {
      const anotherSkillId = '507f1f77bcf86cd799439022';
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: anotherSkillId,
        modelId: MODEL_ID,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const editSkillInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.editSkillId);
      expect(editSkillInput!.value).toBe(anotherSkillId);
    });

    it('should inject different models correctly', () => {
      const anotherModelId = '507f1f77bcf86cd799439013';
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: anotherModelId,
        systemPrompt: SYSTEM_PROMPT
      });
      const agentNode = runtimeNodes[1];

      const modelInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.aiModelId);
      expect(modelInput!.value).toBe(anotherModelId);
    });

    it('should inject empty system prompt without error', () => {
      const { runtimeNodes } = buildDebugRuntimeNodes({
        skillId: SKILL_ID,
        modelId: MODEL_ID,
        systemPrompt: ''
      });
      const agentNode = runtimeNodes[1];

      const promptInput = agentNode.inputs.find((i) => i.key === NodeInputKeyEnum.aiSystemPrompt);
      expect(promptInput!.value).toBe('');
    });
  });
});

// ═══════════════════════════════════════════════
// describe: debugChat API handler — parameter validation
// ═══════════════════════════════════════════════
describe('debugChat handler — parameter validation', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let skillId: string;

  // Error written via sseErrRes can be checked through the vi.mocked spy
  const getSseErrResMock = () => vi.mocked(responseModule.sseErrRes);

  beforeEach(async () => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    const sandbox = global.systemInstanceConfig.subservice.agentSandbox;
    sandbox.enabled = true;
    Object.assign(sandbox.opensandbox, {
      baseUrl: 'http://mock-opensandbox.local',
      apiKey: 'mock-opensandbox-api-key',
      runtime: 'docker',
      image: 'runtime-image:test',
      useServerProxy: false
    });
    testUser = await getUser(`debug-chat-user-${getNanoid(6)}`);
    vi.clearAllMocks();
    const modelData: LLMModelDataType = {
      modelId: '507f1f77bcf86cd799439012',
      provider: 'test',
      model: 'gpt-4o',
      name: 'GPT-4o',
      type: ModelTypeEnum.llm,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: {
        maxContext: 32000,
        maxResponse: 4000,
        quoteMaxToken: 16000
      }
    };
    const runtimeModel = { ...modelData, ...modelData.config };
    setModelTestMap(
      new Map([
        [`id:${modelData.modelId}`, modelData],
        [`model:${modelData.model}`, modelData]
      ])
    );
    setModelTestSnapshot({ defaultModels: { llm: runtimeModel } });
    debugChatMocks.preChatRound.mockResolvedValue({
      chatId: 'prepared-debug-chat-id',
      responseChatItemId: 'prepared-debug-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    debugChatMocks.createWorkflowStreamResponseContext.mockResolvedValue({
      responseWrite: debugChatMocks.responseWrite,
      flushResume: debugChatMocks.flushResume,
      writeStreamError: debugChatMocks.writeStreamError
    });
    debugChatMocks.dispatchWorkFlow.mockResolvedValue({
      assistantResponses: [{ text: { content: 'debug answer' } }],
      system_memories: { memory: 'value' },
      durationSeconds: 1.2,
      customFeedbacks: ['feedback-id'],
      workflowRuntimeSummary: {
        responseIds: [],
        finishedNodeIds: [],
        citeCollectionIds: [],
        errorCount: 0,
        totalPoints: 0,
        hasLoopRunBreak: false,
        hasToolStop: false,
        hasNestedEnd: false,
        llmInputTokens: 0,
        llmOutputTokens: 0
      }
    });
    debugChatMocks.finalizeChatRound.mockResolvedValue(undefined);
    debugChatMocks.failChatRound.mockResolvedValue(undefined);
    debugChatMocks.updateInteractiveChat.mockResolvedValue(undefined);
    debugChatMocks.getRunningUserInfoByTmbId.mockResolvedValue({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });

    const skill = await insertAgentSkillDoc({
      name: 'Test Debug Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    skillId = String(skill._id);
  });

  it('should reject at the API boundary when skillId is missing', async () => {
    const result = await Call(debugChatApi.default, {
      auth: testUser,
      body: {
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hello' }]
      }
    });
    expect(getSseErrResMock()).not.toHaveBeenCalled();
    expect(result.error?.message ?? result.error).toMatch(/skillId/i);
  });

  it('should reject at the API boundary when chatId is missing', async () => {
    const result = await Call(debugChatApi.default, {
      auth: testUser,
      body: {
        skillId,
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hello' }]
      }
    });
    expect(getSseErrResMock()).not.toHaveBeenCalled();
    expect(result.error?.message ?? result.error).toMatch(/chatId/i);
  });

  it('should reject legacy model without modelId at the API boundary', async () => {
    const result = await Call(debugChatApi.default, {
      auth: testUser,
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hello' }]
      } as any
    });
    expect(getSseErrResMock()).not.toHaveBeenCalled();
    expect(result.error?.message ?? result.error).toMatch(/modelId/i);
  });

  it('should call sseErrRes when messages array is empty', async () => {
    await Call(debugChatApi.default, {
      auth: testUser,
      cookies: {},
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: []
      }
    });
    expect(getSseErrResMock()).toHaveBeenCalled();
    const err = getSseErrResMock().mock.calls[0][1];
    expect(err?.message ?? err).toMatch(/messages/i);
  });

  it('should call sseErrRes when edit-debug sandbox does not exist', async () => {
    await Call(debugChatApi.default, {
      auth: testUser,
      cookies: {},
      headers: {
        origin: 'http://test.local'
      },
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    expect(getSseErrResMock()).toHaveBeenCalled();
    const err = getSseErrResMock().mock.calls[0][1];
    expect(err?.message ?? err).toMatch(/sandbox/i);
  });

  it('should NOT call sseErrRes with sandbox error when edit-debug sandbox exists', async () => {
    // Create sandbox instance
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sandboxId: getEditDebugSandboxId(skillId),
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      userId: ChatSourceTypeEnum.skillEdit,
      status: 'running',
      teamId: testUser.teamId,
      image: 'test-image:latest',
      versionId: 'version-1',
      createdAt: now,
      lastActiveAt: now
    });

    await Call(debugChatApi.default, {
      auth: testUser,
      cookies: {},
      headers: {
        origin: 'http://test.local'
      },
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });

    // sseErrRes must NOT be called with a sandbox-not-found error
    const calls = getSseErrResMock().mock.calls;
    const hasSandboxError = calls.some(([, err]) => /sandbox/i.test(err?.message ?? ''));
    expect(hasSandboxError).toBe(false);
  });

  it('should reject read-only collaborators before running edit-debug sandbox', async () => {
    const reader = await getUser(`debug-chat-reader-${getNanoid(6)}`, testUser.teamId);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.agentSkill,
      teamId: testUser.teamId,
      resourceId: skillId,
      tmbId: reader.tmbId,
      permission: ReadPermissionVal
    });

    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sandboxId: getEditDebugSandboxId(skillId),
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      userId: ChatSourceTypeEnum.skillEdit,
      status: 'running',
      teamId: testUser.teamId,
      image: 'test-image:latest',
      versionId: 'version-1',
      createdAt: now,
      lastActiveAt: now
    });

    await Call(debugChatApi.default, {
      auth: reader,
      cookies: {},
      headers: {
        origin: 'http://test.local'
      },
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });

    expect(getSseErrResMock()).toHaveBeenCalled();
    const err = getSseErrResMock().mock.calls[0][1];
    expect(err?.message ?? err).toBe(SkillErrEnum.unAuthSkill);
    expect(debugChatMocks.preChatRound).not.toHaveBeenCalled();
    expect(debugChatMocks.createWorkflowStreamResponseContext).not.toHaveBeenCalled();
    expect(debugChatMocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('should prepare and finalize a skill debug chat round with prepared ids', async () => {
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sandboxId: getEditDebugSandboxId(skillId),
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      userId: ChatSourceTypeEnum.skillEdit,
      status: 'running',
      teamId: testUser.teamId,
      image: 'test-image:latest',
      versionId: 'version-1',
      createdAt: now,
      lastActiveAt: now
    });

    await Call(debugChatApi.default, {
      auth: testUser,
      cookies: {},
      headers: {
        origin: 'http://test.local'
      },
      body: {
        skillId,
        chatId: 'debug-chat-id',
        responseChatItemId: 'client-response-id',
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });

    expect(debugChatMocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId: 'debug-chat-id',
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        source: ChatSourceEnum.test,
        responseChatItemId: 'client-response-id',
        userContent: expect.objectContaining({
          obj: ChatRoleEnum.Human
        })
      })
    );
    expect(debugChatMocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'prepared-debug-chat-id',
        responseChatItemId: 'prepared-debug-response-id',
        chatConfig: {
          fileSelectConfig: expect.objectContaining({
            canSelectFile: true,
            canSelectImg: true,
            maxFiles: 10
          })
        }
      })
    );
    expect(
      debugChatMocks.dispatchWorkFlow.mock.calls[0]?.[0]?.agentSandboxPrepareActions
    ).toBeUndefined();
    expect(debugChatMocks.finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'prepared-debug-chat-id',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        source: ChatSourceEnum.test,
        aiContent: expect.objectContaining({
          dataId: 'prepared-debug-response-id',
          value: [{ text: { content: 'debug answer' } }],
          memories: { memory: 'value' },
          customFeedbacks: ['feedback-id']
        })
      })
    );

    const doneWriteIndex = debugChatMocks.responseWrite.mock.calls.findIndex(
      ([payload]) => payload.data === '[DONE]'
    );
    expect(doneWriteIndex).toBeGreaterThanOrEqual(0);
    expect(debugChatMocks.finalizeChatRound.mock.invocationCallOrder[0]).toBeLessThan(
      debugChatMocks.responseWrite.mock.invocationCallOrder[doneWriteIndex]
    );
  });

  it.each(['owner', 'collaborator', 'unshared'] as const)(
    'checks model permission separately from skill edit permission (%s)',
    async (scenario) => {
      const modelOwner =
        scenario === 'owner'
          ? testUser
          : await getUser(`model-owner-${getNanoid(6)}`, testUser.teamId);
      const modelId = '507f1f77bcf86cd799439013';
      await createAIModel({
        _id: modelId,
        model: 'private-debug-model',
        name: 'Private debug model',
        provider: 'openai',
        type: ModelTypeEnum.llm,
        scope: ModelScopeEnum.team,
        teamId: testUser.teamId,
        tmbId: modelOwner.tmbId,
        isActive: true,
        config: { maxContext: 8192, maxResponse: 2048, quoteMaxToken: 4000 }
      });
      if (scenario === 'collaborator') {
        await insertResourcePermissionDoc({
          resourceType: PerResourceTypeEnum.model,
          resourceId: modelId,
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          permission: ReadPermissionVal
        });
      }
      const now = new Date();
      await getSandboxInstanceCollection().insertOne({
        provider: 'opensandbox',
        sandboxId: getEditDebugSandboxId(skillId),
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        userId: ChatSourceTypeEnum.skillEdit,
        status: 'running',
        teamId: testUser.teamId,
        image: 'test-image:latest',
        versionId: 'version-1',
        createdAt: now,
        lastActiveAt: now
      });

      await Call(debugChatApi.default, {
        auth: testUser,
        cookies: {},
        headers: { origin: 'http://test.local' },
        body: {
          skillId,
          chatId: getNanoid(),
          responseChatItemId: getNanoid(),
          modelId,
          messages: [{ role: 'user', content: 'hi' }]
        }
      });
      if (scenario === 'unshared') {
        const error = getSseErrResMock().mock.calls[0]?.[1];
        expect(error?.message ?? error).toBe(ModelErrEnum.unAuthModel);
        expect(debugChatMocks.preChatRound).not.toHaveBeenCalled();
        expect(debugChatMocks.dispatchWorkFlow).not.toHaveBeenCalled();
      } else {
        expect(getSseErrResMock()).not.toHaveBeenCalled();
        expect(debugChatMocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('rejects debugChat for unknown creationStatus even when an edit sandbox is already running', async () => {
    const now = new Date();
    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sandboxId: getEditDebugSandboxId(skillId),
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      userId: ChatSourceTypeEnum.skillEdit,
      status: 'running',
      teamId: testUser.teamId,
      image: 'test-image:latest',
      versionId: 'version-1',
      createdAt: now,
      lastActiveAt: now
    });
    await connectionMongo.connection
      .db!.collection('agent_skills')
      .updateOne({ _id: new Types.ObjectId(skillId) }, { $set: { creationStatus: 'archiving' } });

    await Call(debugChatApi.default, {
      auth: testUser,
      cookies: {},
      headers: { origin: 'http://test.local' },
      body: {
        skillId,
        chatId: getNanoid(),
        responseChatItemId: getNanoid(),
        modelId: '507f1f77bcf86cd799439012',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });

    const error = getSseErrResMock().mock.calls[0]?.[1];
    expect(error?.message ?? error).toBe(SkillErrEnum.noStorage);
    expect(debugChatMocks.preChatRound).not.toHaveBeenCalled();
    expect(debugChatMocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
