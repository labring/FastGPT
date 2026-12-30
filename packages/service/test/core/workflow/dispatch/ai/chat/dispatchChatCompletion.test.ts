import { useLLMResponseAccumulator } from '@fastgpt/service/core/ai/llm/request/hooks/useLLMResponseAccumulator';
import { createStreamResponse } from '@fastgpt/service/core/ai/llm/request/response/stream';
import { createCompleteResponse } from '@fastgpt/service/core/ai/llm/request/response/complete';
import { AiChatQuoteRole } from '@fastgpt/global/core/workflow/template/system/aiChat';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { dispatchChatCompletion } from '@fastgpt/service/core/workflow/dispatch/ai/chat/dispatchChatCompletion';
import type { ChatProps } from '@fastgpt/service/core/workflow/dispatch/ai/chat/type';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { ModerationActionEnum } from '@fastgpt/global/core/plugin/moderation/constants';
import type { CheckContentByPolicyResult } from '@fastgpt/global/core/plugin/moderation/type';
import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { loadRequestMessages } from '@fastgpt/service/core/ai/llm/utils';
import { stripGeneratedMediaAttachmentAnchors } from '@fastgpt/service/core/ai/llm/mediaAttachmentAnchor';
import * as moderationChecker from '@fastgpt/service/core/plugin/moderation/checker';
import {
  createTestWorkflowFileContext,
  runInTestWorkflowContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import { axios } from '@fastgpt/service/common/api/axios';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';

const fixture = vi.hoisted(() => ({
  requestMock: vi.fn(),
  useRealFileFlow: false,
  useRealDatasetCite: false,
  mockInputFiles: [] as Array<{ type: string; url: string; name?: string }>,
  modelSupportsAudio: false,
  modelSupportsVideo: false
}));
const { requestMock } = fixture;
vi.mock('@fastgpt/service/core/ai/llm/request', () => ({ createLLMResponse: fixture.requestMock }));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getModelData: () => ({ modelId: 'model', name: 'model', config: { maxResponse: 4096 } }),
    getLLMModelData: () => ({ modelId: 'model', name: 'model', config: { maxResponse: 4096 } })
  }),
  getTeamModelHandle: async () => ({
    getModelData: () => ({
      modelId: 'model',
      name: 'model',
      config: {
        maxResponse: 4096,
        maxContext: 8192,
        audio: fixture.modelSupportsAudio,
        video: fixture.modelSupportsVideo
      }
    }),
    getLLMModelData: () => ({
      modelId: 'model',
      name: 'model',
      config: {
        maxResponse: 4096,
        maxContext: 8192,
        audio: fixture.modelSupportsAudio,
        video: fixture.modelSupportsVideo
      }
    })
  })
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/chat/chatMessages', async (importOriginal) => {
  const mod =
    await importOriginal<
      typeof import('@fastgpt/service/core/workflow/dispatch/ai/chat/chatMessages')
    >();
  return {
    ...mod,
    getChatMessages: async (props: Parameters<typeof mod.getChatMessages>[0]) =>
      fixture.useRealFileFlow ? mod.getChatMessages(props) : []
  };
});
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/chat/datasetCite', async (importOriginal) => {
  const mod =
    await importOriginal<
      typeof import('@fastgpt/service/core/workflow/dispatch/ai/chat/datasetCite')
    >();
  return {
    ...mod,
    getDatasetCiteData: async (props: Parameters<typeof mod.getDatasetCiteData>[0]) =>
      fixture.useRealDatasetCite ? mod.getDatasetCiteData(props) : { userInput: 'question' }
  };
});
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/chat/fileContext', async (importOriginal) => {
  const mod =
    await importOriginal<
      typeof import('@fastgpt/service/core/workflow/dispatch/ai/chat/fileContext')
    >();
  return {
    ...mod,
    getAIChatFileContextConfig: (props: Parameters<typeof mod.getAIChatFileContextConfig>[0]) =>
      fixture.useRealFileFlow ? mod.getAIChatFileContextConfig(props) : {},
    getInputFiles: (props: Parameters<typeof mod.getInputFiles>[0]) =>
      fixture.useRealFileFlow ? mod.getInputFiles(props) : fixture.mockInputFiles
  };
});
vi.mock('@fastgpt/service/core/workflow/dispatch/context', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/workflow/dispatch/context')>();
  return {
    ...actual,
    getWorkflowContext: () =>
      fixture.useRealFileFlow
        ? actual.getWorkflowContext()
        : {
            checkIsStopping: () => false,
            fileContext: { limits: { maxFileAmount: 20, maxBytesPerFile: 1024 } }
          }
  };
});
vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: () => ({ totalPoints: 7 })
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 1),
  countGptMessagesTokensBatch: vi.fn(async (groups: unknown[]) => groups.map(() => 1)),
  countPromptTokensBatch: vi.fn(async (texts: unknown[]) => texts.map(() => 1))
}));

describe('dispatchChatCompletion token summary', () => {
  it.each(['success', 'empty', 'error'])(
    '保留 %s 返回的模型 usage，计费行为不变',
    async (status) => {
      requestMock.mockResolvedValueOnce({
        completeMessages: [],
        answerText: 'answer',
        finish_reason: 'stop',
        requestId: 'req',
        usage: { inputTokens: 13, outputTokens: 4 },
        ...(status === 'empty' ? { responseEmptyTip: 'empty response' } : {}),
        ...(status === 'error' ? { error: 'LLM failed' } : {})
      });
      const nodeSummary = createNodeSummary();
      const usagePush = vi.fn();
      const result = await dispatchChatCompletion({
        node: { name: 'Chat', inputs: [] },
        histories: [],
        runningUserInfo: { teamId: 'team', tmbId: 'member', hasVerifiedMember: true },
        runningAppInfo: { teamId: 'team' },
        externalProvider: {},
        params: { userChatInput: 'question' },
        nodeSummary,
        usagePush
      } as any);
      expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
        inputTokens: 13,
        outputTokens: 4
      });
      expect(nodeSummary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
      if (status !== 'success') expect(result.rawError).toBeDefined();
      if (status === 'empty') expect(usagePush).not.toHaveBeenCalled();
      else
        expect(usagePush).toHaveBeenCalledWith([
          expect.objectContaining({ inputTokens: 13, outputTokens: 4, totalPoints: 7 })
        ]);
    }
  );

  it('请求抛错且没有 usage 时保持零值', async () => {
    requestMock.mockRejectedValueOnce(new Error('network'));
    const nodeSummary = createNodeSummary();
    const result = await dispatchChatCompletion({
      node: { name: 'Chat', inputs: [] },
      histories: [],
      runningUserInfo: { teamId: 'team', tmbId: 'member', hasVerifiedMember: true },
      runningAppInfo: { teamId: 'team' },
      externalProvider: {},
      params: { userChatInput: 'question' },
      nodeSummary,
      usagePush: vi.fn()
    } as any);
    expect(result.rawError).toBeDefined();
    expect(nodeSummary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
  });
});

describe('dispatchChatCompletion media file inputs', () => {
  const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;

  afterEach(() => {
    fixture.useRealFileFlow = false;
    fixture.useRealDatasetCite = false;
    fixture.modelSupportsAudio = false;
    fixture.modelSupportsVideo = false;
    getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    vi.restoreAllMocks();
  });

  it.each(
    (
      [
        [true, true, false],
        [true, true, true],
        [false, true, false],
        [false, true, true],
        [true, false, false],
        [true, false, true]
      ] as const
    ).flatMap(([nodeMedia, modelMedia, uploadMedia]) =>
      (['audio', 'video'] as const).map(
        (media) => [media, nodeMedia, modelMedia, uploadMedia] as const
      )
    )
  )(
    '%s：节点=%s、模型=%s、上传=%s；附件只受节点和模型能力控制',
    async (media, nodeMedia, modelMedia, uploadMedia) => {
      const url =
        media === 'audio'
          ? 'https://samplelib.com/mp3/sample-3s.mp3'
          : 'https://files.example.com/download?token=video';
      fixture.useRealFileFlow = true;
      fixture.modelSupportsAudio = media === 'audio' && modelMedia;
      fixture.modelSupportsVideo = media === 'video' && modelMedia;
      getTestInstanceConfig().feature.multipleDataToBase64 = false;
      const head = vi.spyOn(axios, 'head').mockResolvedValue({
        headers: { 'content-type': 'video/mp4' }
      });
      const get = vi.spyOn(axios, 'get');
      let requestMessages: ChatCompletionMessageParam[] = [];
      requestMock.mockClear().mockImplementation(async ({ body }) => {
        requestMessages = await loadRequestMessages({
          messages: body.messages,
          useAudio: body.useAudio,
          useVideo: body.useVideo
        });
        return {
          completeMessages: requestMessages,
          answerText: 'answer',
          finish_reason: 'stop',
          requestId: 'req',
          usage: { inputTokens: 1, outputTokens: 1 }
        };
      });

      const { fileContext } = await prepareWorkflowFileContext({
        query: [],
        histories: [],
        scope: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          uid: 'user-1',
          chatId: 'chat-1'
        },
        maxFileAmount: 5
      });
      const variableState = await WorkflowVariableState.create({
        timezone: 'Asia/Shanghai',
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          name: 'App',
          teamId: 'team',
          tmbId: 'member'
        },
        uid: 'user-1',
        chatId: 'chat-1',
        maxFileAmount: 5,
        variablesConfig: [
          {
            key: 'file',
            label: '文件',
            description: '',
            type: VariableInputEnum.file,
            valueType: WorkflowIOValueTypeEnum.arrayString
          }
        ],
        inputVariables: { file: [{ url, type: ChatFileTypeEnum.file }] },
        resolveInputFile: async (file) =>
          (await fileContext.register({ file, source: 'variable' }))?.modelUrl
      });
      expect(variableState.get('file')).toEqual([url]);
      const result = await runWithContext(
        { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
        () =>
          dispatchChatCompletion({
            node: {
              name: 'Chat',
              inputs: [{ key: NodeInputKeyEnum.fileUrlList, value: ['global', 'file'] }]
            },
            histories: [],
            runningUserInfo: { teamId: 'team', tmbId: 'member', hasVerifiedMember: true },
            runningAppInfo: { teamId: 'team' },
            externalProvider: {},
            chatConfig: {
              fileSelectConfig: {
                canSelectAudio: uploadMedia,
                canSelectVideo: uploadMedia,
                maxFiles: 0
              }
            },
            params: {
              model: 'gemini-3.8-flash',
              userChatInput: '识别一下文件内容',
              fileUrlList: variableState.get('file'),
              aiChatAudio: media === 'audio' && nodeMedia,
              aiChatVideo: media === 'video' && nodeMedia
            },
            nodeSummary: createNodeSummary(),
            usagePush: vi.fn()
          } as any)
      );

      expect(result.error).toBeUndefined();
      expect(requestMock).toHaveBeenCalledTimes(1);
      expect(requestMessages[0].content).toEqual(
        nodeMedia && modelMedia
          ? [
              {
                type: 'text',
                text:
                  media === 'audio'
                    ? '[Attached audio: sample-3s.mp3]'
                    : '[Attached video: download]'
              },
              media === 'audio'
                ? { type: 'input_audio', input_audio: { data: url, format: 'mp3' } }
                : { type: 'video_url', video_url: { url } },
              { type: 'text', text: 'question' }
            ]
          : 'question'
      );
      expect(head).toHaveBeenCalledTimes(media === 'video' ? 1 : 0);
      expect(get).not.toHaveBeenCalled();
    }
  );

  const createMediaChatProps = ({
    nodeName = 'Chat',
    bindFileUrlInput = true,
    histories = [],
    params
  }: {
    nodeName?: string;
    bindFileUrlInput?: boolean;
    histories?: ChatProps['histories'];
    params: Partial<ChatProps['params']>;
  }): ChatProps => {
    const node: RuntimeNodeItemType = {
      nodeId: `node-${nodeName}`,
      name: nodeName,
      flowNodeType: FlowNodeTypeEnum.chatNode,
      inputs: bindFileUrlInput
        ? [
            {
              key: NodeInputKeyEnum.fileUrlList,
              label: 'fileUrlList',
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              valueType: WorkflowIOValueTypeEnum.arrayString,
              value: ['global', 'file']
            }
          ]
        : [],
      outputs: []
    };
    return {
      timezone: 'Asia/Shanghai',
      externalProvider: {},
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        teamId: 'team',
        tmbId: 'member',
        name: 'App'
      },
      runningUserInfo: {
        username: 'tester',
        teamName: 'Team',
        memberName: 'Member',
        contact: '',
        teamId: 'team',
        tmbId: 'member',
        hasVerifiedMember: true
      },
      uid: 'user-1',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      histories,
      query: [],
      stream: false,
      node,
      runtimeNodes: [node],
      runtimeNodesMap: new Map([[node.nodeId, node]]),
      runtimeEdges: [],
      params: {
        modelId: 'gemini-3.8-flash',
        isResponseAnswerText: true,
        userChatInput: 'question',
        history: 6,
        ...params
      },
      nodeSummary: createNodeSummary(),
      usagePush: vi.fn()
    };
  };

  const cite = '[0123456789abcdef01234567](CITE)';
  const media =
    '<video data-cite-ids="0123456789abcdef01234567"></video><audio data-cite-ids="abcdef0123456789abcdef01"></audio>';

  it.each([
    { source: 'reasoning_content', retain: true },
    { source: 'reasoning_content', retain: false },
    { source: 'think', retain: true },
    { source: 'think', retain: false },
    { source: 'reasoning_content', retain: false, legacy: true }
  ])(
    '关闭角标时，$source 与正文的分片、节点输出和本轮历史按调用方设置 $retain 保留媒体',
    async ({ source, retain, legacy }) => {
      fixture.useRealFileFlow = true;
      fixture.useRealDatasetCite = true;
      const workflowStreamResponse = vi.fn();
      requestMock.mockImplementationOnce(async ({ body, onStreaming, onReasoning }) => {
        const reasoning = `思考${cite}${media}[`;
        const result = await createStreamResponse({
          body,
          response: (async function* () {
            const tagged = source === 'think';
            if (!tagged) {
              for (const reasoning_content of reasoning) {
                yield { choices: [{ delta: { reasoning_content } }] };
              }
            }
            const prefix = tagged ? `<think>${reasoning}</think>` : '';
            for (const content of `${prefix}参考${cite}资料${media}`) {
              yield { choices: [{ delta: { content } }] };
            }
          })(),
          onStreaming,
          onReasoning
        });
        const accumulator = useLLMResponseAccumulator();
        accumulator.appendResponse(result);
        return {
          ...result,
          completeMessages: [
            { role: 'assistant', content: '上轮' + cite, reasoning_content: '推理' + cite },
            { role: 'user', content: '问题' },
            accumulator.buildAssistantMessage()
          ],
          requestId: 'req',
          usage: { inputTokens: 1, outputTokens: 1 }
        };
      });
      const props = createMediaChatProps({
        bindFileUrlInput: false,
        params: { quoteQA: [], aiChatQuoteSettings: { replyLanguage: '中文', showCite: false } }
      });
      if (legacy) props.node.inputs.push({ ...AiChatQuoteRole, value: 'user' });
      const result = await runWithContext(
        {
          fileContext: await createTestWorkflowFileContext(),
          checkIsStopping: () => false,
          mcpClientMemory: {},
          workflowStreamResponse
        },
        () => dispatchChatCompletion({ ...props, stream: true, retainDatasetCite: retain })
      );
      const expected = '参考资料' + (retain ? media : '');
      const expectedReasoning = '思考' + (retain ? media : '') + '[';
      const deltas = workflowStreamResponse.mock.calls.map(
        ([event]) => event.data.choices[0].delta
      );
      expect(deltas.map((delta) => delta.content).join('')).toBe(expected);
      expect(deltas.map((delta) => delta.reasoning_content).join('')).toBe(expectedReasoning);
      expect(result[DispatchNodeResponseKeyEnum.reasoningText]).toBe(expectedReasoning);
      expect(result.data?.reasoningText).toBe(expectedReasoning);
      expect(
        result.data?.history.map(({ value }) =>
          'reasoning' in value[0] ? value[0].reasoning?.content : undefined
        )
      ).toEqual(['推理' + cite, undefined, expectedReasoning]);
      expect(result[DispatchNodeResponseKeyEnum.answerText]).toBe(expected);
      expect(result.data?.answerText).toBe(expected);
      expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toBe(expected);
      expect(result.data?.history.map(({ value }) => value[0].text?.content)).toEqual([
        '上轮' + cite,
        '问题',
        expected
      ]);
    }
  );

  it.each([
    { showCite: true, retain: true, expected: true },
    { showCite: false, retain: true, expected: false },
    { showCite: true, retain: false, expected: false },
    { showCite: false, retain: false, expected: false },
    { showCite: false, retain: true, expected: true, legacy: true }
  ])(
    '角标开关 $showCite、调用方设置 $retain 和旧节点兼容（%#）',
    async ({ showCite, retain, expected, legacy }) => {
      fixture.useRealFileFlow = true;
      fixture.useRealDatasetCite = true;
      requestMock.mockClear().mockImplementationOnce(async ({ body }) => ({
        ...(await createCompleteResponse({
          body,
          response: {
            id: 'req',
            created: 0,
            object: 'chat.completion',
            model: 'test',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                logprobs: null,
                message: {
                  role: 'assistant',
                  content: '联系客户服务' + cite + media,
                  refusal: null
                }
              }
            ]
          }
        })),
        completeMessages: [],
        requestId: 'req',
        usage: { inputTokens: 1, outputTokens: 1 }
      }));
      const props = createMediaChatProps({
        bindFileUrlInput: false,
        params: {
          userChatInput: '怎么申请退款？',
          systemPrompt: '系统提示',
          aiChatQuoteSettings: { replyLanguage: '英文', showCite },
          quoteQA: [
            {
              id: '0123456789abcdef01234567',
              datasetId: 'ds',
              collectionId: 'col',
              sourceName: '退款规则',
              chunkIndex: 0,
              q: '联系客户服务',
              a: '',
              updateTime: new Date(),
              score: []
            }
          ]
        }
      });
      if (legacy) {
        props.node.inputs.push({ ...AiChatQuoteRole, value: 'system' });
        props.params.aiChatQuoteRole = 'system';
        props.params.quoteTemplate = '{{q}}';
        props.params.quotePrompt = '旧模板：{{quote}}';
      }
      const result = await runInTestWorkflowContext(() =>
        dispatchChatCompletion({ ...props, retainDatasetCite: retain })
      );
      expect(result.error).toBeUndefined();
      expect(requestMock).toHaveBeenCalledTimes(1);
      const body = requestMock.mock.calls[0][0].body;
      expect(result[DispatchNodeResponseKeyEnum.answerText]).toBe(
        '联系客户服务' + (expected ? cite : '') + (retain ? media : '')
      );
      const outbound = await loadRequestMessages(body);
      if (legacy) {
        expect(outbound).toEqual([
          { role: 'system', content: expect.stringContaining('旧模板：联系客户服务') },
          { role: 'user', content: '怎么申请退款？' }
        ]);
        return;
      }
      expect(outbound).toEqual([
        { role: 'system', content: '系统提示' },
        { role: 'user', content: expect.stringContaining('怎么申请退款？') }
      ]);
      const message = String(outbound[1].content);
      expect(message).toContain('联系客户服务');
      expect(message).toContain('- 使用英文回答。');
      expect(message).not.toContain('## 补充规则');
      expect(message.includes('(CITE)')).toBe(showCite);
    }
  );

  it('仅音频文件名命中模型输入审核时在调用模型前拦截，且历史与被过滤附件免审', async () => {
    fixture.useRealFileFlow = true;
    fixture.modelSupportsAudio = true;
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    const bannedAudioUrl = 'https://samplelib.com/mp3/banned-secret.mp3';
    const historyAudioUrl = 'https://samplelib.com/mp3/banned-history.mp3';
    const checkerSpy = vi
      .spyOn(moderationChecker, 'checkContentByPolicy')
      .mockImplementation(async ({ text }): Promise<CheckContentByPolicyResult> => {
        if (text.includes('banned-secret.mp3')) {
          return {
            action: ModerationActionEnum.block,
            isPass: false,
            text,
            verdict: 'block',
            hits: [],
            keywords: ['banned-secret.mp3']
          };
        }
        return {
          action: ModerationActionEnum.pass,
          isPass: true,
          text,
          verdict: 'pass',
          hits: [],
          keywords: []
        };
      });
    requestMock.mockClear().mockResolvedValue({
      completeMessages: [],
      answerText: 'ok',
      finish_reason: 'stop',
      requestId: 'req',
      usage: { inputTokens: 1, outputTokens: 1 }
    });

    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      },
      maxFileAmount: 5
    });
    const historiesWithBannedAudio: ChatProps['histories'] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.audio,
              name: 'banned-history.mp3',
              url: historyAudioUrl
            }
          },
          { text: { content: 'old question' } }
        ]
      },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'old answer' } }] }
    ];

    // 1. 开启音频能力时，仅文件名命中审核策略，必须在调用模型前单次审核并拦截。
    const blockedResult = await runWithContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () =>
        dispatchChatCompletion(
          createMediaChatProps({
            histories: historiesWithBannedAudio,
            params: {
              fileUrlList: [bannedAudioUrl],
              aiChatAudio: true
            }
          })
        )
    );

    expect(blockedResult.rawError).toBeDefined();
    expect(requestMock).not.toHaveBeenCalled();
    expect(checkerSpy).toHaveBeenCalledTimes(1);
    const moderatedText = checkerSpy.mock.calls[0]?.[0]?.text ?? '';
    expect(moderatedText).toContain('[Attached audio: banned-secret.mp3]');
    expect(moderatedText).toContain('question');
    expect(moderatedText).not.toContain('banned-history.mp3');

    // 2. 关闭音频能力时，本轮附件被过滤，文件名不进入审核，请求正常放行。
    checkerSpy.mockClear();
    const allowedResult = await runWithContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () =>
        dispatchChatCompletion(
          createMediaChatProps({
            histories: historiesWithBannedAudio,
            params: {
              fileUrlList: [bannedAudioUrl],
              aiChatAudio: false
            }
          })
        )
    );

    expect(allowedResult.rawError).toBeUndefined();
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(checkerSpy).toHaveBeenCalledTimes(1);
    const filteredModeratedText = checkerSpy.mock.calls[0]?.[0]?.text ?? '';
    expect(filteredModeratedText).toBe('question');
    expect(filteredModeratedText).not.toContain('banned-secret.mp3');
    expect(filteredModeratedText).not.toContain('banned-history.mp3');
  });

  it('节点输出历史回放到关闭音视频的下游节点时，不残留生成的孤立标记并保留用户原文', async () => {
    fixture.useRealFileFlow = true;
    fixture.useRealDatasetCite = true;
    fixture.modelSupportsAudio = true;
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    const audioUrl = 'https://samplelib.com/mp3/sample-3s.mp3';
    const userLiteralText = '[Attached audio: user-typed.mp3] 请结合上下文回答';
    let downstreamMessages: ChatCompletionMessageParam[] = [];

    requestMock.mockClear().mockImplementationOnce(async ({ body }) => {
      const outbound = await loadRequestMessages({
        messages: body.messages,
        useAudio: body.useAudio,
        useVideo: body.useVideo
      });
      // 模拟 createLLMResponse：供应商拿到含锚点的 outbound，可复用 completeMessages 按来源剥离生成锚点。
      expect(outbound[0]?.content).toEqual([
        { type: 'text', text: '[Attached audio: sample-3s.mp3]' },
        { type: 'input_audio', input_audio: { data: audioUrl, format: 'mp3' } },
        { type: 'text', text: userLiteralText }
      ]);
      return {
        requestMessages: outbound,
        completeMessages: [
          ...stripGeneratedMediaAttachmentAnchors(outbound),
          { role: 'assistant', content: 'first answer' }
        ],
        answerText: 'first answer',
        finish_reason: 'stop',
        requestId: 'req-1',
        usage: { inputTokens: 1, outputTokens: 1 }
      };
    });

    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      },
      maxFileAmount: 5
    });

    const firstResult = await runWithContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () =>
        dispatchChatCompletion(
          createMediaChatProps({
            nodeName: 'Chat1',
            params: {
              userChatInput: userLiteralText,
              fileUrlList: [audioUrl],
              aiChatAudio: true
            }
          })
        )
    );

    const exportedHistory = firstResult.data?.history ?? [];
    expect(exportedHistory).toEqual([
      { obj: ChatRoleEnum.Human, value: [{ text: { content: userLiteralText } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'first answer' } }] }
    ]);

    requestMock.mockImplementationOnce(async ({ body }) => {
      downstreamMessages = await loadRequestMessages({
        messages: body.messages,
        useAudio: body.useAudio,
        useVideo: body.useVideo
      });
      return {
        completeMessages: downstreamMessages,
        answerText: 'second answer',
        finish_reason: 'stop',
        requestId: 'req-2',
        usage: { inputTokens: 1, outputTokens: 1 }
      };
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      dispatchChatCompletion(
        createMediaChatProps({
          nodeName: 'Chat2',
          bindFileUrlInput: false,
          histories: exportedHistory,
          params: {
            userChatInput: 'follow up',
            aiChatAudio: false,
            aiChatVideo: false
          }
        })
      )
    );

    expect(downstreamMessages).toEqual([
      { role: 'user', content: userLiteralText },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'follow up' }
    ]);
  });
});

describe('dispatchChatCompletion empty input guard', () => {
  afterEach(() => {
    fixture.useRealDatasetCite = false;
    fixture.mockInputFiles = [];
    requestMock.mockReset();
  });

  const runDispatch = (params: Record<string, unknown>) => {
    requestMock.mockClear();
    return dispatchChatCompletion({
      node: { name: 'Chat', inputs: [] },
      histories: [],
      runningUserInfo: { teamId: 'team', tmbId: 'member', hasVerifiedMember: true },
      runningAppInfo: { teamId: 'team' },
      externalProvider: {},
      params,
      nodeSummary: createNodeSummary(),
      usagePush: vi.fn()
    } as any);
  };

  it.each([
    { label: 'default user role', aiChatQuoteRole: undefined },
    { label: 'explicit system role', aiChatQuoteRole: 'system' }
  ])(
    'rejects empty userChatInput with empty quoteQA and no files ($label)',
    async ({ aiChatQuoteRole }) => {
      fixture.useRealDatasetCite = true;

      const result = await runDispatch({
        userChatInput: '',
        quoteQA: [],
        aiChatQuoteRole
      });

      expect(requestMock).not.toHaveBeenCalled();
      expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
        errorText: 'chat:AI_input_is_empty'
      });
    }
  );

  it('rejects empty rendered input when custom user quotePrompt omits {{question}} and quoteQA is empty', async () => {
    fixture.useRealDatasetCite = true;

    const result = await runDispatch({
      userChatInput: 'hello',
      quoteQA: [],
      aiChatQuoteRole: 'user',
      quotePrompt: '{{quote}}'
    });

    expect(requestMock).not.toHaveBeenCalled();
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      errorText: 'chat:AI_input_is_empty'
    });
  });

  it('allows file-only requests when userChatInput is empty under default user quote role', async () => {
    fixture.useRealDatasetCite = true;
    fixture.mockInputFiles = [
      { type: ChatFileTypeEnum.image, url: 'https://example.com/a.png', name: 'a.png' }
    ];
    requestMock.mockResolvedValueOnce({
      completeMessages: [],
      answerText: 'described image',
      finish_reason: 'stop',
      requestId: 'req-file-only',
      usage: { inputTokens: 10, outputTokens: 5 }
    });

    const result = await runDispatch({
      userChatInput: '',
      aiChatQuoteSettings: { replyLanguage: '英文', showCite: false, additionalRules: '补充规则' },
      quoteQA: []
    });

    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(result.error).toBeUndefined();
    expect(result[DispatchNodeResponseKeyEnum.answerText]).toBe('described image');
  });

  it('allows legacy user quotePrompt requests with substantive quoteQA even when userChatInput is empty', async () => {
    fixture.useRealDatasetCite = true;
    requestMock.mockResolvedValueOnce({
      completeMessages: [],
      answerText: 'summarized quote',
      finish_reason: 'stop',
      requestId: 'req-quote-only',
      usage: { inputTokens: 20, outputTokens: 10 }
    });

    const result = await runDispatch({
      userChatInput: '',
      aiChatQuoteRole: 'user',
      quotePrompt: '{{quote}}',
      quoteTemplate: '{{q}}',
      quoteQA: [
        {
          id: 'chunk-1',
          datasetId: 'ds-1',
          collectionId: 'col-1',
          sourceName: 'doc.md',
          chunkIndex: 0,
          q: 'retrieved knowledge content',
          a: '',
          updateTime: new Date(),
          score: []
        }
      ]
    });

    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(result.error).toBeUndefined();
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      query: 'retrieved knowledge content'
    });
  });

  it('allows custom user quotePrompt containing expanded workflow variable content when quoteQA and userChatInput are empty', async () => {
    fixture.useRealDatasetCite = true;
    requestMock.mockResolvedValueOnce({
      completeMessages: [],
      answerText: 'summary from variable',
      finish_reason: 'stop',
      requestId: 'req-var-prompt',
      usage: { inputTokens: 18, outputTokens: 8 }
    });

    const result = await runDispatch({
      userChatInput: '',
      aiChatQuoteRole: 'user',
      quotePrompt: '请总结：来自上游变量的正文\n{{quote}}',
      quoteQA: []
    });

    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(result.error).toBeUndefined();
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      query: '请总结：来自上游变量的正文\n'
    });
  });
});
