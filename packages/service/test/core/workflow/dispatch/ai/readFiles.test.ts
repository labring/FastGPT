import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AgentNodeResponseDisplay } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/interface';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const { getFileContentByUrlMock } = vi.hoisted(() => ({
  getFileContentByUrlMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/fileContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/fileContext')>()),
  getFileContentByUrl: getFileContentByUrlMock
}));

import { dispatchWorkflowReadFiles } from '@fastgpt/service/core/workflow/dispatch/ai/readFiles';

describe('dispatchWorkflowReadFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the shared JSON response and node response for parsed files', async () => {
    getFileContentByUrlMock.mockImplementation(async ({ onPdfParseUsage }) => {
      onPdfParseUsage({
        moduleName: 'PDF enhanced parse',
        totalPoints: 12,
        pages: 3
      });

      return {
        name: 'parsed.pdf',
        content: 'Alpha content'
      };
    });

    const result = await dispatchWorkflowReadFiles({
      files: [{ url: 'https://files.example.com/input.pdf' }],
      teamId: 'team_1',
      tmbId: 'tmb_1',
      customPdfParse: true,
      usageId: 'usage_1',
      maxFileAmount: 20
    });

    expect(getFileContentByUrlMock).toHaveBeenCalledWith({
      url: 'https://files.example.com/input.pdf',
      teamId: 'team_1',
      tmbId: 'tmb_1',
      customPdfParse: true,
      usageId: 'usage_1',
      fileContext: undefined,
      validateExternalUrlDomain: false,
      onPdfParseUsage: expect.any(Function)
    });
    expect(JSON.parse(result.response)).toEqual([
      {
        name: 'parsed.pdf',
        content: 'Alpha content'
      }
    ]);
    expect(result.usages).toEqual([
      {
        moduleName: 'PDF enhanced parse',
        totalPoints: 12,
        pages: 3
      }
    ]);
    expect(result.nodeResponse).toEqual({
      moduleType: FlowNodeTypeEnum.readFiles,
      moduleName: 'chat:read_file',
      moduleLogo: AgentNodeResponseDisplay.readFile.moduleLogo,
      readFiles: [
        {
          name: 'parsed.pdf',
          url: 'https://files.example.com/input.pdf'
        }
      ]
    });
  });

  it('returns per-file failures through error without mixing them into content', async () => {
    getFileContentByUrlMock.mockRejectedValue(new Error('download failed'));

    const result = await dispatchWorkflowReadFiles({
      files: [
        {
          name: 'report.pdf',
          url: 'https://files.example.com/report.pdf'
        },
        {
          url: 'https://files.example.com/unknown.pdf'
        }
      ],
      teamId: 'team_1',
      tmbId: 'tmb_1',
      maxFileAmount: 20
    });

    expect(JSON.parse(result.response)).toEqual([
      {
        name: 'report.pdf',
        content: '',
        error: 'download failed'
      },
      {
        name: 'https://files.example.com/unknown.pdf',
        content: '',
        error: 'download failed'
      }
    ]);
    expect(result.nodeResponse.readFiles).toEqual([
      {
        name: 'report.pdf',
        url: 'https://files.example.com/report.pdf'
      },
      {
        name: 'https://files.example.com/unknown.pdf',
        url: 'https://files.example.com/unknown.pdf'
      }
    ]);
  });

  it('checks file access before parsing and keeps authorized files when another file is denied', async () => {
    getFileContentByUrlMock.mockResolvedValue({ name: 'allowed.pdf', content: 'PDF content' });
    const validateFile = vi.fn(async ({ url }: { url: string }) => {
      if (url.endsWith('/denied.pdf')) throw new Error('File belongs to another chat');
    });

    const result = await dispatchWorkflowReadFiles({
      files: [
        { url: 'https://files.example.com/allowed.pdf' },
        { url: 'https://files.example.com/denied.pdf' }
      ],
      teamId: 'team_1',
      tmbId: 'tmb_1',
      maxFileAmount: 20,
      validateFile
    });

    expect(getFileContentByUrlMock).toHaveBeenCalledTimes(1);
    expect(validateFile).toHaveBeenCalledTimes(2);
    expect(JSON.parse(result.response)).toEqual([
      { name: 'allowed.pdf', content: 'PDF content' },
      {
        name: 'https://files.example.com/denied.pdf',
        content: '',
        error: 'File belongs to another chat'
      }
    ]);
  });

  it('only reads the first maxFileAmount items with at most 5 concurrent tasks', async () => {
    let activeTasks = 0;
    let maxActiveTasks = 0;
    const pendingResolvers: Array<() => void> = [];
    getFileContentByUrlMock.mockImplementation(async ({ url }: { url: string }) => {
      activeTasks += 1;
      maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
      await new Promise<void>((resolve) => pendingResolvers.push(resolve));
      activeTasks -= 1;

      return {
        name: url.split('/').at(-1) ?? 'file',
        content: `content:${url}`
      };
    });

    const resultPromise = dispatchWorkflowReadFiles({
      files: Array.from({ length: 8 }, (_, index) => ({
        url: `https://files.example.com/${index + 1}.pdf`
      })),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      maxFileAmount: 7
    });

    await vi.waitFor(() => expect(getFileContentByUrlMock).toHaveBeenCalledTimes(5));
    expect(activeTasks).toBe(5);

    pendingResolvers.splice(0, 5).forEach((resolve) => resolve());
    await vi.waitFor(() => expect(getFileContentByUrlMock).toHaveBeenCalledTimes(7));
    pendingResolvers.splice(0).forEach((resolve) => resolve());

    const result = await resultPromise;
    expect(maxActiveTasks).toBe(5);
    expect(getFileContentByUrlMock).toHaveBeenCalledTimes(7);
    expect(JSON.parse(result.response)).toHaveLength(7);
    expect(result.nodeResponse.readFiles.at(-1)?.url).toBe('https://files.example.com/7.pdf');
  });

  it('returns corrective observation without invoking parser when a directly attached media file is passed', async () => {
    const audioUrl = 'https://files.example.com/v2-abc.mp3';
    const fileContext = await createTestWorkflowFileContext();
    fileContext.registerExternalFile({
      name: 'scene-010.mp3',
      type: ChatFileTypeEnum.audio,
      url: audioUrl
    });

    const result = await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () =>
        dispatchWorkflowReadFiles({
          files: [{ url: audioUrl }],
          teamId: 'team_1',
          tmbId: 'tmb_1',
          maxFileAmount: 20,
          attachedMediaUrls: new Map([[audioUrl, ChatFileTypeEnum.audio]])
        })
    );

    expect(getFileContentByUrlMock).not.toHaveBeenCalled();
    expect(JSON.parse(result.response)).toEqual([
      {
        name: 'scene-010.mp3',
        content: '',
        error:
          'This audio file is already attached directly in the conversation message. Understand it directly and answer the user without calling read_files.'
      }
    ]);
  });

  it('returns corrective observation for unregistered media delivered directly in the outbound message', async () => {
    const imageUrl = 'https://files.example.com/extracted-photo.png';
    const result = await dispatchWorkflowReadFiles({
      files: [{ url: imageUrl }],
      teamId: 'team_1',
      tmbId: 'tmb_1',
      maxFileAmount: 20,
      attachedMediaUrls: new Map([[imageUrl, ChatFileTypeEnum.image]])
    });

    expect(getFileContentByUrlMock).not.toHaveBeenCalled();
    expect(JSON.parse(result.response)).toEqual([
      {
        name: imageUrl,
        content: '',
        error:
          'This image file is already attached directly in the conversation message. Understand it directly and answer the user without calling read_files.'
      }
    ]);
  });

  it('does not claim a fileContext-registered media file is attached when it is absent from outbound attachedMediaUrls', async () => {
    const strippedHistoryAudioUrl = 'https://files.example.com/history-voice.mp3';
    const fileContext = await createTestWorkflowFileContext();
    fileContext.registerExternalFile({
      name: 'history-voice.mp3',
      type: ChatFileTypeEnum.audio,
      url: strippedHistoryAudioUrl
    });

    const result = await runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () =>
        dispatchWorkflowReadFiles({
          files: [{ url: strippedHistoryAudioUrl }],
          teamId: 'team_1',
          tmbId: 'tmb_1',
          maxFileAmount: 20,
          attachedMediaUrls: new Map()
        })
    );

    expect(getFileContentByUrlMock).not.toHaveBeenCalled();
    expect(JSON.parse(result.response)).toEqual([
      {
        name: 'history-voice.mp3',
        content: '',
        error:
          'read_files only reads text document files (such as PDF, DOCX, TXT, CSV) and does not parse audio files.'
      }
    ]);
  });

  it.each([
    'https://files.example.com/scan.png?filename=report.pdf',
    'https://files.example.com/scan.png'
  ])(
    'preserves document parsing path for unregistered external URL %s even with media pathname suffix',
    async (docUrl) => {
      getFileContentByUrlMock.mockResolvedValue({
        name: 'report.pdf',
        content: 'parsed pdf text'
      });

      const result = await dispatchWorkflowReadFiles({
        files: [{ url: docUrl }],
        teamId: 'team_1',
        tmbId: 'tmb_1',
        maxFileAmount: 20,
        attachedMediaUrls: new Map()
      });

      expect(getFileContentByUrlMock).toHaveBeenCalledWith(
        expect.objectContaining({
          url: docUrl
        })
      );
      expect(JSON.parse(result.response)).toEqual([
        {
          name: 'report.pdf',
          content: 'parsed pdf text'
        }
      ]);
    }
  );
});
