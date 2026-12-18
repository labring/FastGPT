import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { SANDBOX_READ_FILE_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { LLMModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { createWorkflowAgentToolProvider } from '@fastgpt/service/core/workflow/dispatch/ai/agent/toolProvider';
import type { WorkflowAgentToolProviderContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent/toolProvider/type';
import { resolveSandboxRuntimePath } from '@fastgpt/service/core/ai/sandbox/utils';
import { runSandboxTools } from '@fastgpt/service/core/ai/sandbox/application/toolCall';
import { formatDatasetSearchToolResponse } from '@fastgpt/service/core/workflow/dispatch/dataset/toolResponse';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import {
  getWorkflowContext,
  runWithContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import { runInTestWorkflowContext } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  runtime: vi.fn(),
  search: vi.fn(),
  raw: vi.fn(),
  activeApp: vi.fn(),
  activeDataset: vi.fn(),
  collection: vi.fn(),
  chunk: vi.fn(),
  rows: vi.fn(),
  dataset: vi.fn(),
  allowed: vi.fn(),
  share: vi.fn(),
  app: vi.fn(),
  moderate: vi.fn()
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/service', () => ({
  ensureSandboxRuntime: m.runtime
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/dataset', () => ({
  dispatchAgentDatasetSearch: m.search
}));
vi.mock('@fastgpt/service/support/permission/app/auth', async (orig) => ({
  ...(await orig<object>()),
  authAppByTmbId: m.app
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', async (orig) => ({
  ...(await orig<object>()),
  authDatasetByTmbId: m.dataset
}));
vi.mock('@fastgpt/service/support/permission/collection/auth', async (orig) => ({
  ...(await orig<object>()),
  resolveReadableCollectionIds: m.allowed
}));
vi.mock('@fastgpt/service/support/permission/publish/authLink', async (orig) => ({
  ...(await orig<object>()),
  authOutLinkValid: m.share
}));
vi.mock('@fastgpt/service/common/s3/sources/rawText', () => ({
  getS3RawTextSource: () => ({ getRawTextBuffer: m.raw })
}));
vi.mock('@fastgpt/service/core/plugin/moderation/modelInput', async (orig) => ({
  ...(await orig<object>()),
  checkToolResultModeration: m.moderate
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/quota', async (orig) => ({
  ...(await orig<object>()),
  checkDockerSandboxDiskQuota: vi.fn()
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/diskCheck', () => ({
  enqueueSandboxDiskCheck: vi.fn()
}));
vi.mock('@fastgpt/dal/db/container', async (orig) => {
  const actual = await orig<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) =>
      token.name === 'DatasetCollectionRepository'
        ? { findById: m.collection }
        : token.name === 'DatasetDataRepository'
          ? { findQuoteDetailById: m.chunk, iterateCollectionExportRows: m.rows }
          : token.name === 'DatasetRepository'
            ? { existsActive: m.activeDataset }
            : token.name === 'AppRepository'
              ? { findActiveById: m.activeApp }
              : actual.injectRepo(token)
  };
});

const id = '100000000000000000000001',
  datasetId = '200000000000000000000002',
  collectionId = '300000000000000000000003';
const collection = {
  teamId: 'team',
  datasetId,
  _id: collectionId,
  updateTime: new Date(0),
  hashRawText: hashStr('# Saved\nEnd'),
  rawTextLength: 11,
  fileId: `dataset/${datasetId}/source.txt`
};
const quote = {
  id,
  datasetId,
  collectionId,
  q: 'Snippet',
  a: '',
  sourceName: 'Fixture',
  updateTime: new Date(0),
  score: [],
  indexes: [],
  chunkIndex: 0
};
const share = {
  appId: 'app',
  outLinkConfig: { _id: 'record', teamId: 'team', showFullText: true, canDownloadSource: true }
};
const tool = (name: string, args: object) => ({
  id: 'call-' + name,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) }
});
let dir: string;
let written: string[];
let sandboxClient: Awaited<ReturnType<typeof getSandboxClient>>;

function session({
  source = true,
  sandbox = true,
  child = false,
  member = true,
  authTmbId = true
} = {}) {
  const context: WorkflowAgentToolProviderContext = {
    chatId: 'chat',
    uid: 'user',
    responseChatItemId: 'answer',
    stream: false,
    timezone: 'UTC',
    modelData: LLMModelDataSchema.parse({
      type: 'llm',
      provider: 'fixture',
      model: 'fixture',
      modelId: 'fixture',
      name: 'Fixture',
      config: { maxContext: 2048, maxResponse: 256, quoteMaxToken: 256 }
    }),
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      teamId: 'team',
      sourceId: 'app',
      name: 'Fixture',
      tmbId: 'owner',
      isChildApp: child
    },
    runningUserInfo: {
      teamId: 'team',
      tmbId: 'member',
      username: 'fixture',
      teamName: 'Fixture',
      memberName: 'Member',
      contact: '',
      hasVerifiedMember: member,
      isAnonymousVisitor: !member,
      ...(source
        ? { datasetExportSource: { appId: 'app', share: { shareId: 'share', id: 'record' } } }
        : {})
    },
    params: {
      userChatInput: 'Fixture',
      systemPrompt: '',
      agent_datasetParams: {
        datasets: [{ datasetId, name: 'Fixture', vectorModel: { model: 'fixture' } }],
        searchMode: DatasetSearchModeEnum.embedding,
        authTmbId
      }
    },
    getSubAppInfo: () => ({ name: 'dataset_search', avatar: '' }),
    getSubApp: () => undefined,
    currentFiles: [],
    completionTools: [],
    query: [],
    externalProvider: {},
    ...(sandbox ? { sandboxClient } : {})
  };
  const provider = createWorkflowAgentToolProvider({ context, executeToolFactory: () => vi.fn() });
  const search = async (): Promise<ChatCompletionMessageParam[]> => {
    const call = tool('dataset_search', { query: ['Fixture'] });
    const r = await provider.datasetSearchExecutor!({ call, messages: [] });
    return [{ role: 'tool', tool_call_id: call.id, content: r.response }];
  };
  const run = (messages: ChatCompletionMessageParam[], citationId = id) =>
    provider.executeTool({
      call: tool('dataset_export_markdown', { citationId }),
      messages
    });
  return { provider, search, run, sandboxClient };
}

describe('Agent current-turn Markdown export', () => {
  beforeEach(async () => {
    Object.values(m).forEach((mock) => mock.mockReset());
    dir = await mkdtemp(join(tmpdir(), 'fastgpt-dataset-export-'));
    written = [];
    m.runtime.mockResolvedValue({
      resource: { teamId: 'team' },
      opensandbox: {
        writeFiles: async ([{ path, data }]: { path: string; data: string }[]) => {
          await writeFile(path, data);
          written.push(path);
          return [{}];
        },
        readFileStream: async function* (path: string) {
          yield await readFile(path);
        }
      }
    });
    sandboxClient = await getSandboxClient({
      sandboxId: 'sandbox',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app',
      userId: 'member',
      chatId: 'chat'
    });
    vi.spyOn(sandboxClient, 'resolveRuntimePath').mockImplementation((path, options) =>
      resolveSandboxRuntimePath({
        path,
        options,
        runtimePaths: { workspaceRoot: dir, sessionWorkDirectory: dir }
      })
    );
    m.search.mockResolvedValue({
      response: JSON.stringify(formatDatasetSearchToolResponse([quote]), null, 2),
      nodeResponse: { quoteList: [quote] }
    });
    m.raw.mockResolvedValue({ text: '# Saved\nEnd' });
    m.dataset.mockResolvedValue({ dataset: { teamId: 'team' } });
    m.share.mockResolvedValue(share);
    m.collection.mockResolvedValue(collection);
    m.chunk.mockResolvedValue({ collectionId });
    m.rows.mockImplementation(async function* () {
      yield { q: 'First', a: 'Answer' };
      yield { q: 'Second' };
    });
    m.moderate.mockImplementation(async ({ response }) => response);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(['parsed_text', 'indexed_chunks'])(
    'search → export %s → sandbox_read_file',
    async (kind) =>
      runInTestWorkflowContext(async () => {
        if (kind === 'indexed_chunks') m.raw.mockResolvedValue(null);
        const s = session();
        expect(s.provider.buildRuntimeTools().map((t) => t.function.name)).toContain(
          'dataset_export_markdown'
        );
        const exported = await s.run(await s.search());
        const result = JSON.parse(exported.response);
        expect(result).toEqual({
          source: kind,
          format: 'markdown',
          path: expect.stringMatching(/^dataset-[a-z0-9-]+\.md$/)
        });
        const read = await runSandboxTools({
          toolName: SANDBOX_READ_FILE_TOOL_NAME,
          args: JSON.stringify({ path: result.path }),
          sandboxClient: s.sandboxClient
        });
        expect(read.success).toBe(true);
        expect(read.response).toBe(
          kind === 'parsed_text' ? '1→# Saved\n2→End' : '1→First\n2→Answer\n3→\n4→Second'
        );
      })
  );

  it.each([
    'unseen',
    'previous turn',
    'parallel',
    'moderated',
    'full text off',
    'download off',
    'changed source',
    'ACL revoked',
    'disabled',
    'deleted citation',
    'late revoke',
    'cancelled content'
  ] as const)('does not write: %s', async (reason) =>
    runInTestWorkflowContext(async () => {
      let s = session();
      let messages = await s.search();
      if (reason === 'previous turn') s = session();
      if (reason === 'parallel') messages = [];
      if (reason === 'moderated')
        messages = [{ role: 'tool', tool_call_id: 'call-dataset_search', content: 'Filtered' }];
      if (reason === 'full text off' || reason === 'download off')
        m.share.mockResolvedValue({
          ...share,
          outLinkConfig: {
            ...share.outLinkConfig,
            [reason === 'full text off' ? 'showFullText' : 'canDownloadSource']: false
          }
        });
      if (reason === 'changed source')
        m.share.mockResolvedValue({
          ...share,
          outLinkConfig: { ...share.outLinkConfig, _id: 'different-record' }
        });
      if (reason === 'ACL revoked') m.allowed.mockResolvedValue([]);
      if (reason === 'disabled') m.collection.mockResolvedValue({ ...collection, forbid: true });
      if (reason === 'deleted citation') m.chunk.mockResolvedValue(null);
      if (reason === 'late revoke')
        m.allowed.mockResolvedValueOnce(undefined).mockResolvedValue([]);
      if (reason === 'cancelled content') m.moderate.mockResolvedValue('Filtered');
      expect((await s.run(messages, reason === 'unseen' ? datasetId : id)).response).toContain(
        'unavailable'
      );
      expect(written).toEqual([]);
    })
  );

  it('rejects oversized collections instead of writing a partial export', async () =>
    runInTestWorkflowContext(async () => {
      m.raw.mockResolvedValue(null);
      m.rows.mockImplementation(async function* () {
        for (let i = 0; i < 8193; i += 1) yield { q: 'line' };
      });
      const s = session();
      expect((await s.run(await s.search())).response).toBe('Document exceeds export limit.');
      expect(written).toHaveLength(0);
    }));

  it('falls back to indexed chunks when the cached parse does not match the published document', async () =>
    runInTestWorkflowContext(async () => {
      m.raw.mockResolvedValue({ text: 'unpublished revision' });
      const s = session();
      const meta = JSON.parse((await s.run(await s.search())).response);
      expect(meta.source).toBe('indexed_chunks');
      expect(await readFile(join(dir, meta.path), 'utf8')).toBe('First\nAnswer\n\nSecond');
    }));

  it.each([true, false])(
    'anonymous share only exports static published datasets (snapshot: %s)',
    async (published) =>
      runInTestWorkflowContext(async () => {
        m.activeDataset.mockResolvedValue(true);
        m.activeApp.mockResolvedValue({ teamId: 'team' });
        m.share.mockResolvedValue({
          ...share,
          outLinkConfig: { ...share.outLinkConfig, allowAnonymous: true }
        });
        const scope = getWorkflowContext().getChildContext({
          resourceContext: createWorkflowResourceContext({
            teamId: 'team',
            resources: published ? [{ type: 'dataset', id: datasetId }] : []
          })
        });
        await runWithContext(scope, async () => {
          const s = session({ member: false, authTmbId: false });
          const exported = await s.run(await s.search());
          if (published) expect(JSON.parse(exported.response).format).toBe('markdown');
          else expect(exported.response).toContain('unavailable');
          expect(written).toHaveLength(published ? 1 : 0);
          expect(m.dataset).not.toHaveBeenCalled();
        });
      })
  );

  it('does not advertise export without a sandbox, trusted source or matching root app', () =>
    runInTestWorkflowContext(async () => {
      for (const s of [
        session({ sandbox: false }),
        session({ source: false }),
        session({ child: true })
      ])
        expect(s.provider.buildRuntimeTools()).toHaveLength(0);
    }));
});
