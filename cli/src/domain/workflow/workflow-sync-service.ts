import z from 'zod';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { compactWorkflowReferenceSnapshots } from '@fastgpt/global/common/workflow/editor/runtime/documentRules';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { AppTypeList, type AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { SelectedToolItemTypeSchema } from '@fastgpt/global/core/app/formEdit/type';
import { serializeAgentTool } from '@fastgpt/global/core/app/formEdit/utils';
import { ChatItemMiniSchema, UserChatItemValueItemSchema } from '@fastgpt/global/core/chat/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { CanonicalSelectedToolsValueSchema } from '@fastgpt/global/core/workflow/migration';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { WorkflowTemplateBasicTypeSchema } from '@fastgpt/global/core/workflow/type';
import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { GetAppDetailResponseType } from '@fastgpt/global/openapi/core/app/common/api';
import {
  PublishAppResponseSchema,
  type GetAppVersionDetailResponseType,
  type PublishAppResponseType
} from '@fastgpt/global/openapi/core/app/version/api';
import { ChatTestPropsSchema } from '@fastgpt/global/openapi/core/chat/completion/api';
import type { WorkflowDebugResponse } from '@fastgpt/global/openapi/core/workflow/api';
import { getWorkflowChecksum } from '@fastgpt/workflow-core/domain/checksum';
import { ensureSystemConfigNode } from '@fastgpt/workflow-core/domain/defaults';
import {
  WorkflowCommandError,
  WorkflowValidationError
} from '@fastgpt/workflow-core/domain/diagnostic';
import { compileStoreWorkflow } from '@fastgpt/workflow-core/store/compile';
import { decompileStoreWorkflow } from '@fastgpt/workflow-core/store/decompile';
import { createTranslator } from '@fastgpt/workflow-core/template/i18n';
import { createWorkflowTemplateBundleProvider } from '@fastgpt/workflow-core/template/provider';
import {
  validateWorkflow,
  validateWorkflowForPublication
} from '@fastgpt/workflow-core/validation';
import type { FileIoAdapter } from '../../infra/fs/file-io';
import type { FastGptHttpClient } from '../../infra/http/fastgpt-http-client';
import type { WorkflowTemplateLoader } from '../../infra/workflow/template-loader';
import { CliApiError, CliArgumentError, CliAuthError } from '../../shared/errors';
import { isPlainObject } from '../../shared/input';
import { redactValue } from '../../shared/redact';
import { createChangedResult, createDryRunResult, createSuccessResult } from '../../shared/result';
import type { CliResult } from '../../shared/types';
import { formatWorkflowWarnings, withWorkflowErrorMapping } from './workflow-error';
import {
  WORKFLOW_FILE_NAME,
  readWorkflowDocument,
  readWorkflowSyncState,
  writeWorkflowDocument,
  writeWorkflowSyncState
} from './workflow-workspace';

export const WorkflowTestExpectSchema = z.object({
  answerContains: z.array(z.string()).optional(),
  answerNotContains: z.array(z.string()).optional(),
  answerRegex: z.string().min(1).optional(),
  nodeExecuted: z.array(z.string().min(1)).optional(),
  nodeSkipped: z.array(z.string().min(1)).optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
  noNodeError: z.boolean().optional()
});

export const WorkflowTestCaseSchema = z.object({
  name: z.string().min(1),
  query: z.union([z.string(), z.array(UserChatItemValueItemSchema)]),
  variables: z.record(z.string(), z.unknown()).optional(),
  history: z.array(ChatItemMiniSchema).optional(),
  entryNodes: z.array(z.string().min(1)).optional(),
  expect: WorkflowTestExpectSchema.optional()
});

export type WorkflowTestCase = z.infer<typeof WorkflowTestCaseSchema>;

export const WorkflowTestFileSchema = z.union([
  z.array(WorkflowTestCaseSchema).min(1),
  z.object({
    appId: z.string().min(1).optional(),
    cases: z.array(WorkflowTestCaseSchema).min(1)
  })
]);

export type WorkflowSyncServiceDeps = {
  fileIo: FileIoAdapter;
  templateLoader: WorkflowTemplateLoader;
  env: NodeJS.ProcessEnv;
  readStdin: () => Promise<string>;
};

export type WorkflowSyncService = {
  pull: (params: {
    client: FastGptHttpClient;
    dir: string;
    locale: string;
    appId?: string;
    versionId?: string;
    force?: boolean;
    dryRun?: boolean;
  }) => Promise<CliResult>;
  diff: (params: { client: FastGptHttpClient; dir: string; appId?: string }) => Promise<CliResult>;
  save: (params: {
    client: FastGptHttpClient;
    dir: string;
    appId?: string;
    force?: boolean;
    dryRun?: boolean;
  }) => Promise<CliResult>;
  publish: (params: {
    client: FastGptHttpClient;
    dir: string;
    appId?: string;
    versionName?: string;
    force?: boolean;
    dryRun?: boolean;
  }) => Promise<CliResult>;
  debug: (params: {
    client: FastGptHttpClient;
    dir: string;
    appId?: string;
    remote?: boolean;
    query?: string;
    variables?: Record<string, unknown>;
    history?: z.infer<typeof ChatItemMiniSchema>[];
    entryNodes?: string[];
    chatId?: string;
    usageId?: string;
    timeoutMs?: number;
    dryRun?: boolean;
  }) => Promise<CliResult>;
  test: (params: {
    client: FastGptHttpClient;
    dir: string;
    appId?: string;
    remote?: boolean;
    casesSource?: string;
    query?: string;
    variables?: Record<string, unknown>;
    failFast?: boolean;
    timeoutMs?: number;
    dryRun?: boolean;
  }) => Promise<CliResult>;
  chatTest: (params: {
    client: FastGptHttpClient;
    dir: string;
    appId?: string;
    local?: boolean;
    remote?: boolean;
    messages: unknown[];
    chatId?: string;
    variables?: Record<string, unknown>;
    responseChatItemId?: string;
    detail?: boolean;
    timeoutMs?: number;
    dryRun?: boolean;
  }) => Promise<CliResult>;
};

function parseObjectIdOrThrow(value: string, label = 'App ID'): string {
  const parsed = ObjectIdSchema.safeParse(value.trim());
  if (!parsed.success) {
    throw new CliArgumentError(`${label} "${value}" must be a valid 24-character ObjectId.`);
  }
  return parsed.data;
}

function normalizeUserQuery(
  query: string | z.infer<typeof UserChatItemValueItemSchema>[] | undefined
): z.infer<typeof UserChatItemValueItemSchema>[] {
  if (query === undefined) {
    return [];
  }
  if (typeof query === 'string') {
    return query.length > 0 ? [{ text: { content: query } }] : [];
  }
  return query;
}

function isDeepEqual(actual: unknown, expected: unknown): boolean {
  if (actual === expected) {
    return true;
  }
  if (actual === null || expected === null || typeof actual !== typeof expected) {
    return false;
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) {
      return false;
    }
    return actual.every((item, idx) => isDeepEqual(item, expected[idx]));
  }
  if (typeof actual === 'object') {
    const actualRecord = actual as Record<string, unknown>;
    const expectedRecord = expected as Record<string, unknown>;
    const actualKeys = Object.keys(actualRecord);
    const expectedKeys = Object.keys(expectedRecord);
    if (actualKeys.length !== expectedKeys.length) {
      return false;
    }
    return expectedKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(actualRecord, key) &&
        isDeepEqual(actualRecord[key], expectedRecord[key])
    );
  }
  return false;
}

function summarizeDebugResponse(response: WorkflowDebugResponse): {
  executedNodes: string[];
  skippedNodes: string[];
  textOutputs: string[];
  answerText: string;
  nodeErrors: Array<{ nodeId: string; error?: unknown; errorText?: string }>;
} {
  const executedNodes: string[] = [];
  const skippedNodes: string[] = [];
  const textOutputs: string[] = [];
  const nodeErrors: Array<{ nodeId: string; error?: unknown; errorText?: string }> = [];

  for (const [nodeId, entry] of Object.entries(response.nodeResponses ?? {})) {
    if (entry.type === 'run') {
      executedNodes.push(nodeId);
    } else if (entry.type === 'skip') {
      skippedNodes.push(nodeId);
    }
    const nodeRes = entry.response as Record<string, unknown> | undefined;
    if (!nodeRes) {
      continue;
    }
    if (typeof nodeRes.textOutput === 'string' && nodeRes.textOutput.length > 0) {
      textOutputs.push(nodeRes.textOutput);
    }
    const errorCaptured = nodeRes.errorCaptured === true;
    if (!errorCaptured && (nodeRes.error !== undefined || typeof nodeRes.errorText === 'string')) {
      nodeErrors.push({
        nodeId,
        ...(nodeRes.error !== undefined ? { error: nodeRes.error } : {}),
        ...(typeof nodeRes.errorText === 'string' ? { errorText: nodeRes.errorText } : {})
      });
    }
  }

  return {
    executedNodes,
    skippedNodes,
    textOutputs,
    answerText: textOutputs.join('\n'),
    nodeErrors
  };
}

function evaluateWorkflowTestCase({
  testCase,
  summary,
  newVariables
}: {
  testCase: WorkflowTestCase;
  summary: ReturnType<typeof summarizeDebugResponse>;
  newVariables: Record<string, unknown>;
}): { passed: boolean; failures: string[] } {
  const expectConfig = testCase.expect;
  const failures: string[] = [];
  const requireNoNodeError = expectConfig?.noNodeError ?? true;

  if (requireNoNodeError && summary.nodeErrors.length > 0) {
    failures.push(
      `Unexpected node error(s): ${summary.nodeErrors
        .map((err) => `${err.nodeId}: ${err.errorText ?? JSON.stringify(err.error)}`)
        .join('; ')}`
    );
  }

  if (expectConfig?.answerContains) {
    for (const needle of expectConfig.answerContains) {
      if (!summary.answerText.includes(needle)) {
        failures.push(`Expected answer to contain "${needle}".`);
      }
    }
  }

  if (expectConfig?.answerNotContains) {
    for (const forbidden of expectConfig.answerNotContains) {
      if (summary.answerText.includes(forbidden)) {
        failures.push(`Expected answer not to contain "${forbidden}".`);
      }
    }
  }

  if (expectConfig?.answerRegex !== undefined) {
    const regex = new RegExp(expectConfig.answerRegex);
    if (!regex.test(summary.answerText)) {
      failures.push(`Expected answer to match regex /${expectConfig.answerRegex}/.`);
    }
  }

  if (expectConfig?.nodeExecuted) {
    const executedSet = new Set(summary.executedNodes);
    for (const nodeId of expectConfig.nodeExecuted) {
      if (!executedSet.has(nodeId)) {
        failures.push(`Expected node "${nodeId}" to be executed.`);
      }
    }
  }

  if (expectConfig?.nodeSkipped) {
    const skippedSet = new Set(summary.skippedNodes);
    for (const nodeId of expectConfig.nodeSkipped) {
      if (!skippedSet.has(nodeId)) {
        failures.push(`Expected node "${nodeId}" to be skipped.`);
      }
    }
  }

  if (expectConfig?.variables) {
    for (const [key, expectedVal] of Object.entries(expectConfig.variables)) {
      const actualVal = newVariables[key];
      if (!isDeepEqual(actualVal, expectedVal)) {
        failures.push(
          `Expected variable "${key}" to equal ${JSON.stringify(expectedVal)}, received ${JSON.stringify(actualVal)}.`
        );
      }
    }
  }

  return {
    passed: failures.length === 0,
    failures
  };
}

/** 旧服务可能省略空快照。远端读取按内容比较，本地校验和保留显式清除意图。 */
const getRemoteBaselineChecksum = (document: WorkflowDocument) =>
  getWorkflowChecksum({
    ...document,
    referenceSnapshots: document.referenceSnapshots?.length
      ? document.referenceSnapshots
      : undefined
  });

function computeDocumentDiff(localDoc: WorkflowDocument, remoteDoc: WorkflowDocument) {
  const localNodeMap = new Map(localDoc.nodes.map((node) => [node.nodeId, node]));
  const remoteNodeMap = new Map(remoteDoc.nodes.map((node) => [node.nodeId, node]));

  const addedNodes = localDoc.nodes
    .filter((node) => !remoteNodeMap.has(node.nodeId))
    .map((node) => ({ nodeId: node.nodeId, name: node.name, flowNodeType: node.flowNodeType }));
  const removedNodes = remoteDoc.nodes
    .filter((node) => !localNodeMap.has(node.nodeId))
    .map((node) => ({ nodeId: node.nodeId, name: node.name, flowNodeType: node.flowNodeType }));
  const modifiedNodes = localDoc.nodes
    .filter((localNode) => {
      const remoteNode = remoteNodeMap.get(localNode.nodeId);
      return remoteNode !== undefined && JSON.stringify(localNode) !== JSON.stringify(remoteNode);
    })
    .map((localNode) => {
      const remoteNode = remoteNodeMap.get(localNode.nodeId)!;
      const changedFields = (
        ['name', 'intro', 'position', 'inputs', 'outputs', 'catchError', 'parentNodeId'] as const
      ).filter((field) => JSON.stringify(localNode[field]) !== JSON.stringify(remoteNode[field]));
      return {
        nodeId: localNode.nodeId,
        name: localNode.name,
        changedFields
      };
    });

  const localEdgeMap = new Map(localDoc.executionEdges.map((edge) => [JSON.stringify(edge), edge]));
  const remoteEdgeMap = new Map(
    remoteDoc.executionEdges.map((edge) => [JSON.stringify(edge), edge])
  );
  const addedEdges = [...localEdgeMap.entries()]
    .filter(([key]) => !remoteEdgeMap.has(key))
    .map(([, edge]) => edge);
  const removedEdges = [...remoteEdgeMap.entries()]
    .filter(([key]) => !localEdgeMap.has(key))
    .map(([, edge]) => edge);

  const appChanged = JSON.stringify(localDoc.app) !== JSON.stringify(remoteDoc.app);
  const chatConfigChanged =
    JSON.stringify(localDoc.chatConfig) !== JSON.stringify(remoteDoc.chatConfig);
  const referenceSnapshotsChanged = !isDeepEqual(
    localDoc.referenceSnapshots ?? [],
    remoteDoc.referenceSnapshots ?? []
  );

  return {
    appChanged,
    chatConfigChanged,
    referenceSnapshotsChanged,
    nodes: {
      added: addedNodes,
      removed: removedNodes,
      modified: modifiedNodes
    },
    edges: {
      added: addedEdges,
      removed: removedEdges
    }
  };
}

/**
 * 云端工作流同步、调试与自动化测试领域服务。
 */
export function createWorkflowSyncService(deps: WorkflowSyncServiceDeps): WorkflowSyncService {
  const { fileIo, templateLoader, env, readStdin } = deps;

  async function fetchAppDetailOrThrow(
    client: FastGptHttpClient,
    appId: string
  ): Promise<GetAppDetailResponseType> {
    const detail = await client.request<GetAppDetailResponseType>({
      method: 'GET',
      path: '/core/app/detail',
      query: { appId }
    });
    // 后端在无写权限时会将 nodes/edges 置空返回，必须显式拦截避免把空画布当真实草稿覆盖本地。
    if (!detail.permission?.hasWritePer) {
      throw new CliAuthError({
        code: 'AUTH_FORBIDDEN',
        message: `Write permission is required on App "${appId}" to read or modify its workflow.`,
        hint: 'Ask an app admin to grant write permission or switch profile/token.'
      });
    }
    return detail;
  }

  async function resolveAppId({
    explicitAppId,
    dir
  }: {
    explicitAppId?: string;
    dir: string;
  }): Promise<string> {
    if (explicitAppId) {
      return parseObjectIdOrThrow(explicitAppId);
    }
    const syncState = await readWorkflowSyncState({ fileIo, dir });
    if (syncState?.appId) {
      return parseObjectIdOrThrow(syncState.appId, 'Synced App ID');
    }
    const hasLocal = await fileIo.exists(WORKFLOW_FILE_NAME, dir);
    if (hasLocal) {
      const doc = await readWorkflowDocument({ fileIo, dir });
      if (doc.app.appId) {
        return parseObjectIdOrThrow(doc.app.appId, 'workflow.json app.appId');
      }
    }
    throw new CliArgumentError(
      'App ID is required.',
      undefined,
      'Pass <agentId> / --id <id>, or pull a workflow first with: fastgpt agent pull <agentId>'
    );
  }

  async function fetchRemoteWorkflowDocument({
    client,
    appId,
    versionId,
    locale,
    dir
  }: {
    client: FastGptHttpClient;
    appId: string;
    versionId?: string;
    locale: string;
    dir: string;
  }): Promise<{
    detail: GetAppDetailResponseType;
    document: WorkflowDocument;
    remoteContentChecksum: string;
    warnings: string[];
  }> {
    const detail = await fetchAppDetailOrThrow(client, appId);
    const workflowPayload = await (async () => {
      if (!versionId) {
        return {
          nodes: detail.nodes ?? [],
          edges: detail.edges ?? [],
          chatConfig: detail.chatConfig ?? {},
          referenceSnapshots: detail.referenceSnapshots
        };
      }
      const versionDetail = await client.request<GetAppVersionDetailResponseType>({
        method: 'GET',
        path: '/core/app/version/detail',
        query: { appId, versionId: parseObjectIdOrThrow(versionId, 'Version ID') }
      });
      return {
        nodes: versionDetail.nodes ?? [],
        edges: versionDetail.edges ?? [],
        chatConfig: versionDetail.chatConfig ?? {},
        referenceSnapshots: versionDetail.referenceSnapshots
      };
    })();

    const parsedWorkflowPayload = WorkflowTemplateBasicTypeSchema.parse(workflowPayload);

    // 版本保存仅写工作流内容，远端基线须排除服务端 app 元数据。
    const remoteContentChecksum = await getRemoteBaselineChecksum(
      decompileStoreWorkflow({
        workflow: parsedWorkflowPayload,
        app: {}
      })
    );

    const document = decompileStoreWorkflow({
      workflow: parsedWorkflowPayload,
      app: {
        appId: detail._id,
        name: detail.name,
        intro: detail.intro ?? ''
      }
    });

    const templateProvider = createWorkflowTemplateBundleProvider(
      await templateLoader.loadBundle({ locale, env, dir })
    );
    const systemConfigResult = await ensureSystemConfigNode({
      document,
      dependencies: {
        templateProvider,
        locale,
        translate: createTranslator(locale)
      }
    });

    return {
      detail,
      document,
      remoteContentChecksum,
      warnings: formatWorkflowWarnings(systemConfigResult.warnings)
    };
  }

  /** 新状态校验内容基线；旧状态沿用含 app 元信息的完整文档基线，成功保存后再迁移。 */
  async function assertNoRemoteConflict({
    client,
    dir,
    appId,
    localContentChecksum,
    force
  }: {
    client: FastGptHttpClient;
    dir: string;
    appId: string;
    localContentChecksum: string;
    force?: boolean;
  }): Promise<void> {
    if (force) {
      return;
    }
    const syncState = await readWorkflowSyncState({ fileIo, dir });
    if (!syncState || syncState.appId !== appId) {
      return;
    }
    const detail = await fetchAppDetailOrThrow(client, appId);
    const remoteDoc = decompileStoreWorkflow({
      workflow: WorkflowTemplateBasicTypeSchema.parse({
        nodes: detail.nodes ?? [],
        edges: detail.edges ?? [],
        chatConfig: detail.chatConfig ?? {},
        referenceSnapshots: detail.referenceSnapshots
      }),
      app: {}
    });
    const remoteContentChecksum = await getRemoteBaselineChecksum(remoteDoc);
    const expectedRemoteChecksum = syncState.lastRemoteChecksum ?? syncState.lastChecksum;
    const remoteBaselineChecksum =
      syncState.lastRemoteChecksum === undefined
        ? await getRemoteBaselineChecksum({
            ...remoteDoc,
            app: { appId: detail._id, name: detail.name, intro: detail.intro ?? '' }
          })
        : remoteContentChecksum;
    if (
      remoteBaselineChecksum !== expectedRemoteChecksum &&
      remoteContentChecksum !== localContentChecksum
    ) {
      throw new CliArgumentError(
        'Remote workflow has changed since your last sync.',
        {
          appId,
          expectedRemoteChecksum,
          actualRemoteChecksum: remoteBaselineChecksum,
          localChecksum: localContentChecksum
        },
        'Inspect changes with: fastgpt workflow diff or pass --force to overwrite remote draft.'
      );
    }
  }

  /** 优先使用本次保存回执；无回执时仅记录提交内容，避免将其他成员的并发保存纳入基线。 */
  async function resolveSavedRemoteBaseline({
    response,
    submittedChecksum
  }: {
    response: PublishAppResponseType;
    submittedChecksum: string;
  }): Promise<{ checksum: string; warnings: string[] }> {
    const saved = PublishAppResponseSchema.parse(response ?? undefined);
    if (!saved) {
      return {
        checksum: submittedChecksum,
        warnings: [
          'The server did not return a saved workflow snapshot. The sync baseline uses submitted content; if the server normalized it, inspect with "fastgpt workflow diff" and run "fastgpt agent pull" before the next write.'
        ]
      };
    }
    return {
      checksum: await getRemoteBaselineChecksum(
        decompileStoreWorkflow({
          workflow: saved.workflow,
          app: {}
        })
      ),
      warnings: []
    };
  }

  /** CLI 调试输入来自工作流文档，使用与实际运行一致的引用解析。 */
  const getDebugRuntimeNodes = (nodes: StoreNodeItemType[], entryNodeIds: string[]) =>
    storeNodes2RuntimeNodes(nodes, entryNodeIds).map((node) => ({
      ...node,
      inputs: node.inputs.map((input) => ({ ...input, debugValueOverride: false }))
    }));

  async function resolveWorkflowForExecution({
    client,
    dir,
    appId,
    remote
  }: {
    client: FastGptHttpClient;
    dir: string;
    appId: string;
    remote?: boolean;
  }) {
    if (remote) {
      const detail = await fetchAppDetailOrThrow(client, appId);
      return {
        nodes: detail.nodes ?? [],
        edges: detail.edges ?? [],
        chatConfig: detail.chatConfig ?? {}
      };
    }
    const document = await readWorkflowDocument({ fileIo, dir });
    const diagnostics = validateWorkflow(document, { invalidReferencePolicy: 'asEmpty' });
    if (diagnostics.some((item) => item.severity === 'error')) {
      throw new WorkflowValidationError(diagnostics);
    }
    return compileStoreWorkflow(document);
  }

  return {
    pull: ({ client, dir, locale, appId: explicitAppId, versionId, force, dryRun }) =>
      withWorkflowErrorMapping(async () => {
        const appId = await resolveAppId({ explicitAppId, dir });
        const { detail, document, remoteContentChecksum, warnings } =
          await fetchRemoteWorkflowDocument({
            client,
            appId,
            versionId,
            locale,
            dir
          });
        const pulledChecksum = await getWorkflowChecksum(document);

        if (!force && (await fileIo.exists(WORKFLOW_FILE_NAME, dir))) {
          const localDoc = await readWorkflowDocument({ fileIo, dir });
          const localChecksum = await getWorkflowChecksum(localDoc);
          const syncState = await readWorkflowSyncState({ fileIo, dir });
          const hasLocalUnpushed = syncState
            ? localChecksum !== syncState.lastChecksum
            : localChecksum !== pulledChecksum;
          if (hasLocalUnpushed && localChecksum !== pulledChecksum) {
            throw new CliArgumentError(
              'Local workflow.json has unpushed modifications.',
              { localChecksum, remoteChecksum: pulledChecksum },
              'Run: fastgpt workflow diff or pass --force to overwrite local workflow.json.'
            );
          }
        }

        if (dryRun) {
          return createDryRunResult({
            operation: 'agent pull',
            risk: 'write',
            preview: {
              appId,
              name: detail.name,
              ...(versionId ? { versionId } : {}),
              checksum: pulledChecksum,
              nodeCount: document.nodes.length,
              edgeCount: document.executionEdges.length
            },
            warnings
          });
        }

        const filePath = await writeWorkflowDocument({ fileIo, dir, document });
        await writeWorkflowSyncState({
          fileIo,
          dir,
          state: {
            appId,
            baseUrl: client.baseUrl,
            lastSyncedAt: new Date().toISOString(),
            lastChecksum: pulledChecksum,
            lastRemoteChecksum: remoteContentChecksum,
            lastAction: 'pull',
            ...(versionId ? { lastVersionId: versionId } : {})
          }
        });

        return createChangedResult({
          message: `Pulled workflow "${detail.name}" (${appId}) into ${WORKFLOW_FILE_NAME}`,
          data: {
            appId,
            name: detail.name,
            ...(versionId ? { versionId } : {}),
            checksum: pulledChecksum,
            nodeCount: document.nodes.length,
            edgeCount: document.executionEdges.length,
            filePath
          },
          warnings
        });
      }),

    diff: ({ client, dir, appId: explicitAppId }) =>
      withWorkflowErrorMapping(async () => {
        const appId = await resolveAppId({ explicitAppId, dir });
        const localDoc = await readWorkflowDocument({ fileIo, dir });
        const detail = await fetchAppDetailOrThrow(client, appId);
        const remoteDoc = decompileStoreWorkflow({
          workflow: WorkflowTemplateBasicTypeSchema.parse({
            nodes: detail.nodes ?? [],
            edges: detail.edges ?? [],
            chatConfig: detail.chatConfig ?? {},
            referenceSnapshots: detail.referenceSnapshots
          }),
          app: {
            appId: detail._id,
            name: detail.name,
            intro: detail.intro ?? ''
          }
        });
        const snapshots = localDoc.referenceSnapshots ?? remoteDoc.referenceSnapshots;
        const comparisonDoc = (() => {
          if (!snapshots?.length) return localDoc;
          try {
            // 服务端按存储态的输出 ID 裁剪，省略时继承远端快照。
            const compiled = compileStoreWorkflow(localDoc);
            return {
              ...localDoc,
              referenceSnapshots: compactWorkflowReferenceSnapshots({
                ...compiled,
                chatConfig: compiled.chatConfig ?? {},
                referenceSnapshots: snapshots
              })
            };
          } catch (error) {
            // 正在编辑的文档可能尚不能编译；仍允许查看其差异。
            if (!(error instanceof WorkflowCommandError)) throw error;
            return localDoc;
          }
        })();
        const [localChecksum, remoteChecksum] = await Promise.all([
          getRemoteBaselineChecksum(comparisonDoc),
          getRemoteBaselineChecksum(remoteDoc)
        ]);
        const diff = computeDocumentDiff(comparisonDoc, remoteDoc);
        const inSync = localChecksum === remoteChecksum;

        return createSuccessResult({
          data: {
            appId,
            inSync,
            localChecksum,
            remoteChecksum,
            summary: {
              addedNodes: diff.nodes.added.length,
              removedNodes: diff.nodes.removed.length,
              modifiedNodes: diff.nodes.modified.length,
              addedEdges: diff.edges.added.length,
              removedEdges: diff.edges.removed.length,
              appChanged: diff.appChanged,
              chatConfigChanged: diff.chatConfigChanged,
              referenceSnapshotsChanged: diff.referenceSnapshotsChanged
            },
            diff
          }
        });
      }),

    save: ({ client, dir, appId: explicitAppId, force, dryRun }) =>
      withWorkflowErrorMapping(async () => {
        const appId = await resolveAppId({ explicitAppId, dir });
        const document = await readWorkflowDocument({ fileIo, dir });
        // 草稿只要求可重新打开。跳过已删除端点的连线，保留本地文件和未完成的配置。
        const nodeIds = new Set(document.nodes.map((node) => node.nodeId));
        const compiled = compileStoreWorkflow({
          ...document,
          executionEdges: document.executionEdges.filter(
            ({ source, target }) => nodeIds.has(source.nodeId) && nodeIds.has(target.nodeId)
          )
        });
        assertWorkflowDocumentStructure(compiled);
        const localChecksum = await getWorkflowChecksum(document);
        const localContentChecksum = await getRemoteBaselineChecksum(
          decompileStoreWorkflow({
            workflow: WorkflowTemplateBasicTypeSchema.parse(compiled),
            app: {}
          })
        );

        await assertNoRemoteConflict({
          client,
          dir,
          appId,
          localContentChecksum,
          force
        });

        if (dryRun) {
          return createDryRunResult({
            operation: 'agent save',
            risk: 'write',
            preview: {
              appId,
              checksum: localChecksum,
              isPublish: false,
              autoSave: true,
              nodeCount: compiled.nodes.length,
              edgeCount: compiled.edges.length
            }
          });
        }

        const response = await client.request<PublishAppResponseType>({
          method: 'POST',
          path: '/core/app/version/publish',
          query: { appId },
          body: {
            nodes: compiled.nodes,
            edges: compiled.edges,
            chatConfig: compiled.chatConfig,
            referenceSnapshots: compiled.referenceSnapshots,
            isPublish: false,
            autoSave: true,
            returnWorkflow: true
          }
        });
        const { checksum: savedRemoteChecksum, warnings } = await resolveSavedRemoteBaseline({
          response,
          submittedChecksum: localContentChecksum
        });

        await writeWorkflowSyncState({
          fileIo,
          dir,
          state: {
            appId,
            baseUrl: client.baseUrl,
            lastSyncedAt: new Date().toISOString(),
            lastChecksum: localChecksum,
            lastRemoteChecksum: savedRemoteChecksum,
            // 旧同步文件使用 push 表示保存草稿，保留磁盘字段值以兼容已有工作区。
            lastAction: 'push'
          }
        });

        return createChangedResult({
          message: `Saved workflow draft for App ${appId}`,
          data: {
            appId,
            checksum: localChecksum,
            isPublish: false,
            autoSave: true,
            nodeCount: compiled.nodes.length,
            edgeCount: compiled.edges.length
          },
          warnings
        });
      }),

    publish: ({ client, dir, appId: explicitAppId, versionName, force, dryRun }) =>
      withWorkflowErrorMapping(async () => {
        const appId = await resolveAppId({ explicitAppId, dir });
        const document = await readWorkflowDocument({ fileIo, dir });
        const diagnostics = validateWorkflowForPublication(document);
        if (diagnostics.some((item) => item.severity === 'error')) {
          throw new WorkflowValidationError(diagnostics);
        }

        const localChecksum = await getWorkflowChecksum(document);
        const compiled = compileStoreWorkflow(document);
        const localContentChecksum = await getRemoteBaselineChecksum(
          decompileStoreWorkflow({
            workflow: WorkflowTemplateBasicTypeSchema.parse(compiled),
            app: {}
          })
        );
        const resolvedVersionName = versionName ?? `CLI publish ${new Date().toISOString()}`;

        await assertNoRemoteConflict({
          client,
          dir,
          appId,
          localContentChecksum,
          force
        });

        if (dryRun) {
          return createDryRunResult({
            operation: 'agent publish',
            risk: 'write',
            preview: {
              appId,
              checksum: localChecksum,
              isPublish: true,
              versionName: resolvedVersionName,
              nodeCount: compiled.nodes.length,
              edgeCount: compiled.edges.length
            }
          });
        }

        const response = await client.request<PublishAppResponseType>({
          method: 'POST',
          path: '/core/app/version/publish',
          query: { appId },
          body: {
            nodes: compiled.nodes,
            edges: compiled.edges,
            chatConfig: compiled.chatConfig,
            referenceSnapshots: compiled.referenceSnapshots,
            isPublish: true,
            versionName: resolvedVersionName,
            returnWorkflow: true
          }
        });
        const { checksum: savedRemoteChecksum, warnings } = await resolveSavedRemoteBaseline({
          response,
          submittedChecksum: localContentChecksum
        });

        await writeWorkflowSyncState({
          fileIo,
          dir,
          state: {
            appId,
            baseUrl: client.baseUrl,
            lastSyncedAt: new Date().toISOString(),
            lastChecksum: localChecksum,
            lastRemoteChecksum: savedRemoteChecksum,
            lastAction: 'publish',
            lastVersionName: resolvedVersionName
          }
        });

        return createChangedResult({
          message: `Published workflow version "${resolvedVersionName}" for App ${appId}`,
          data: {
            appId,
            checksum: localChecksum,
            isPublish: true,
            versionName: resolvedVersionName,
            nodeCount: compiled.nodes.length,
            edgeCount: compiled.edges.length
          },
          warnings
        });
      }),

    debug: ({
      client,
      dir,
      appId: explicitAppId,
      remote,
      query,
      variables,
      history,
      entryNodes,
      chatId,
      usageId,
      timeoutMs,
      dryRun
    }) =>
      withWorkflowErrorMapping(async () => {
        const appId = await resolveAppId({ explicitAppId, dir });
        const storeWorkflow = await resolveWorkflowForExecution({
          client,
          dir,
          appId,
          remote
        });
        const resolvedEntryNodes =
          entryNodes && entryNodes.length > 0
            ? entryNodes
            : getWorkflowEntryNodeIds(storeWorkflow.nodes);
        const runtimeNodes = getDebugRuntimeNodes(storeWorkflow.nodes, resolvedEntryNodes);
        const runtimeEdges = storeEdges2RuntimeEdges(storeWorkflow.edges);
        const queryItems = normalizeUserQuery(query);

        const body = {
          appId,
          nodes: runtimeNodes,
          edges: runtimeEdges,
          variables: variables ?? {},
          query: queryItems,
          history: history ?? [],
          chatConfig: storeWorkflow.chatConfig,
          ...(chatId ? { chatId } : {}),
          ...(usageId ? { usageId } : {})
        };

        if (dryRun) {
          return createDryRunResult({
            operation: 'workflow debug',
            risk: 'write',
            preview: {
              method: 'POST',
              path: '/core/workflow/debug',
              appId,
              remote: remote === true,
              entryNodeIds: resolvedEntryNodes,
              nodeCount: runtimeNodes.length,
              edgeCount: runtimeEdges.length,
              queryLength: queryItems.length
            }
          });
        }

        const response = await client.request<WorkflowDebugResponse>({
          method: 'POST',
          path: '/core/workflow/debug',
          body,
          timeoutMs: timeoutMs ?? 300_000
        });
        const summary = summarizeDebugResponse(response);

        return createChangedResult({
          message: `Executed workflow debug on App ${appId}`,
          data: {
            appId,
            usageId: response.usageId,
            entryNodeIds: response.entryNodeIds,
            answerText: summary.answerText,
            executedNodes: summary.executedNodes,
            skippedNodes: summary.skippedNodes,
            nodeErrors: summary.nodeErrors,
            newVariables: response.newVariables,
            response
          }
        });
      }),

    test: ({
      client,
      dir,
      appId: explicitAppId,
      remote,
      casesSource,
      query,
      variables,
      failFast,
      timeoutMs,
      dryRun
    }) =>
      withWorkflowErrorMapping(async () => {
        const { fileAppId, testCases } = await (async () => {
          if (casesSource !== undefined) {
            const rawText =
              casesSource === '-' ? await readStdin() : await fileIo.readTextFile(casesSource);
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(rawText);
            } catch {
              throw new CliArgumentError('Test cases file must contain valid JSON.');
            }
            const parsedFile = WorkflowTestFileSchema.parse(parsedJson);
            return Array.isArray(parsedFile)
              ? { fileAppId: undefined, testCases: parsedFile }
              : { fileAppId: parsedFile.appId, testCases: parsedFile.cases };
          }
          if (query !== undefined) {
            return {
              fileAppId: undefined,
              testCases: [
                {
                  name: 'inline-query',
                  query,
                  ...(variables ? { variables } : {}),
                  expect: { noNodeError: true }
                } satisfies WorkflowTestCase
              ]
            };
          }
          throw new CliArgumentError(
            'Either --cases <path> or --query <text> is required for workflow test.',
            undefined,
            'Run: fastgpt workflow test --cases ./cases.json or --query "Hello"'
          );
        })();

        // 提前校验全部正则表达式，防止跑了一半才因配置语法错误失败。
        for (const testCase of testCases) {
          if (testCase.expect?.answerRegex !== undefined) {
            try {
              new RegExp(testCase.expect.answerRegex);
            } catch (error) {
              throw new CliArgumentError(
                `Invalid answerRegex in test case "${testCase.name}": ${error instanceof Error ? error.message : String(error)}`
              );
            }
          }
        }

        const appId = await resolveAppId({
          explicitAppId: explicitAppId ?? fileAppId,
          dir
        });
        const storeWorkflow = await resolveWorkflowForExecution({
          client,
          dir,
          appId,
          remote
        });

        if (dryRun) {
          return createDryRunResult({
            operation: 'workflow test',
            risk: 'write',
            preview: {
              appId,
              remote: remote === true,
              totalCases: testCases.length,
              caseNames: testCases.map((item) => item.name)
            }
          });
        }

        const results: Array<{
          name: string;
          passed: boolean;
          durationMs: number;
          failures: string[];
          answerText: string;
          executedNodes: string[];
          skippedNodes: string[];
          newVariables: Record<string, unknown>;
          usageId: string;
        }> = [];

        for (const testCase of testCases) {
          const caseStartedAt = Date.now();
          const entryNodeIds =
            testCase.entryNodes && testCase.entryNodes.length > 0
              ? testCase.entryNodes
              : getWorkflowEntryNodeIds(storeWorkflow.nodes);
          const runtimeNodes = getDebugRuntimeNodes(storeWorkflow.nodes, entryNodeIds);
          const runtimeEdges = storeEdges2RuntimeEdges(storeWorkflow.edges);
          const mergedVariables = {
            ...(variables ?? {}),
            ...(testCase.variables ?? {})
          };

          const response = await client.request<WorkflowDebugResponse>({
            method: 'POST',
            path: '/core/workflow/debug',
            body: {
              appId,
              nodes: runtimeNodes,
              edges: runtimeEdges,
              variables: mergedVariables,
              query: normalizeUserQuery(testCase.query),
              history: testCase.history ?? [],
              chatConfig: storeWorkflow.chatConfig
            },
            timeoutMs: timeoutMs ?? 300_000
          });

          const summary = summarizeDebugResponse(response);
          const evaluation = evaluateWorkflowTestCase({
            testCase,
            summary,
            newVariables: response.newVariables
          });

          results.push({
            name: testCase.name,
            passed: evaluation.passed,
            durationMs: Date.now() - caseStartedAt,
            failures: evaluation.failures,
            answerText: summary.answerText,
            executedNodes: summary.executedNodes,
            skippedNodes: summary.skippedNodes,
            newVariables: response.newVariables,
            usageId: response.usageId
          });

          if (!evaluation.passed && failFast) {
            break;
          }
        }

        const passedCount = results.filter((item) => item.passed).length;
        const failedCount = results.length - passedCount;

        if (failedCount > 0) {
          throw new CliApiError({
            message: `${failedCount} of ${results.length} workflow test case(s) failed.`,
            details: {
              appId,
              total: testCases.length,
              executed: results.length,
              passed: passedCount,
              failed: failedCount,
              results
            },
            hint: 'Inspect failed case assertions in error.details.results.'
          });
        }

        return createSuccessResult({
          message: `All ${results.length} workflow test case(s) passed.`,
          data: {
            appId,
            total: testCases.length,
            executed: results.length,
            passed: passedCount,
            failed: 0,
            results
          }
        });
      }),

    chatTest: ({
      client,
      dir,
      appId: explicitAppId,
      local,
      remote,
      messages,
      chatId,
      variables,
      responseChatItemId,
      detail,
      timeoutMs,
      dryRun
    }) =>
      withWorkflowErrorMapping(async () => {
        if (local && remote) {
          throw new CliArgumentError('--local and --remote are mutually exclusive.');
        }
        if (!Array.isArray(messages) || messages.length === 0) {
          throw new CliArgumentError(
            'At least one message is required for agent test.',
            undefined,
            'Pass --text "<message>" or --messages \'[{"role":"user","content":"Hello"}]\'.'
          );
        }

        const appId = await resolveAppId({ explicitAppId, dir });
        const hasLocalWorkflow = await fileIo.exists(WORKFLOW_FILE_NAME, dir);
        const resolvedSource: 'local' | 'remote' = local
          ? 'local'
          : remote
            ? 'remote'
            : hasLocalWorkflow
              ? 'local'
              : 'remote';

        const resolvedWorkflow = await (async () => {
          if (resolvedSource === 'local') {
            const document = await readWorkflowDocument({ fileIo, dir });
            const diagnostics = validateWorkflow(document, { invalidReferencePolicy: 'asEmpty' });
            if (diagnostics.some((item) => item.severity === 'error')) {
              throw new WorkflowValidationError(diagnostics);
            }
            const compiled = compileStoreWorkflow(document);
            return {
              appName: document.app.name?.trim() || 'Workflow Test',
              nodes: compiled.nodes,
              edges: compiled.edges,
              chatConfig: compiled.chatConfig ?? {}
            };
          }

          const appDetail = await fetchAppDetailOrThrow(client, appId);
          if (!AppTypeList.includes(appDetail.type as AppTypeEnum)) {
            throw new CliArgumentError(
              `Resource "${appId}" has type "${appDetail.type}", expected an agent (${AppTypeList.join(', ')}).`
            );
          }
          // /core/app/detail 会将 Agent V2 已挂载的 selectedTools 展开成展示态（含完整 NodeIO inputs 且移除 config）；
          // 送入 /core/chat/chatTest 前复用共享 SelectedToolItemTypeSchema 收窄并用 serializeAgentTool 还原为持久化可执行契约。
          const normalizedNodes = (appDetail.nodes ?? []).map((node) => {
            if (!Array.isArray(node.inputs)) return node;
            let changed = false;
            const nextInputs = node.inputs.map((input) => {
              if (input.key !== NodeInputKeyEnum.selectedTools || !Array.isArray(input.value)) {
                return input;
              }
              if (CanonicalSelectedToolsValueSchema.safeParse(input.value).success) {
                return input;
              }
              changed = true;
              const serializedTools = input.value.map((tool) => {
                const canonicalParsed = CanonicalSelectedToolsValueSchema.safeParse([tool]);
                if (canonicalParsed.success) {
                  return canonicalParsed.data[0];
                }
                const displayToolParsed = SelectedToolItemTypeSchema.safeParse(tool);
                if (displayToolParsed.success) {
                  return serializeAgentTool({ tool: displayToolParsed.data });
                }
                throw new CliApiError({
                  message:
                    'Remote Agent draft contains a malformed selectedTools entry that cannot be serialized for chatTest.',
                  hint: 'Open and re-save the Agent in FastGPT, or run "fastgpt agent test --local" against a local workflow.json.'
                });
              });
              return {
                ...input,
                value: serializedTools
              };
            });
            return changed ? { ...node, inputs: nextInputs } : node;
          });
          return {
            appName: appDetail.name || 'Agent Test',
            nodes: normalizedNodes,
            edges: appDetail.edges ?? [],
            chatConfig: appDetail.chatConfig ?? {}
          };
        })();

        const resolvedChatId = chatId?.trim() || getNanoid(24);
        const body = ChatTestPropsSchema.parse({
          appId,
          appName: resolvedWorkflow.appName,
          chatId: resolvedChatId,
          messages,
          nodes: resolvedWorkflow.nodes,
          edges: resolvedWorkflow.edges,
          chatConfig: resolvedWorkflow.chatConfig,
          variables: variables ?? {},
          ...(responseChatItemId ? { responseChatItemId } : {})
        });

        if (dryRun) {
          return createDryRunResult({
            operation: 'agent test',
            risk: 'write',
            preview: redactValue({
              method: 'POST',
              path: '/core/chat/chatTest',
              source: resolvedSource,
              appId: body.appId,
              appName: body.appName,
              chatId: body.chatId,
              nodeCount: body.nodes.length,
              edgeCount: body.edges.length,
              messages: body.messages,
              variables: body.variables
            })
          });
        }

        const answerParts: string[] = [];
        const reasoningParts: string[] = [];
        const nodeResponses: unknown[] = [];
        const toolCallMap = new Map<string, Record<string, unknown>>();
        let flowResponses: unknown;
        let newVariables: Record<string, unknown> | undefined;
        let interactive: unknown;
        let durationSeconds: number | undefined;
        let title: string | undefined;
        let finishReason: string | undefined;
        let streamCompleted = false;

        for await (const sse of client.streamSse({
          method: 'POST',
          path: '/core/chat/chatTest',
          body,
          timeoutMs: timeoutMs ?? 300_000
        })) {
          // 服务端先输出 [DONE]，随后等待会话落库并在失败时追加 error 帧；必须持续消费至流结束。
          if (sse.data === '[DONE]') {
            streamCompleted = true;
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(sse.data);
          } catch {
            continue;
          }

          const eventName = sse.event ?? '';
          if (eventName === SseResponseEventEnum.error) {
            const errObj = isPlainObject(parsed) ? parsed : { message: String(parsed) };
            const errMsg =
              (typeof errObj.message === 'string' && errObj.message) ||
              (typeof errObj.statusText === 'string' && errObj.statusText) ||
              'Agent chatTest execution failed.';
            throw new CliApiError({
              message: errMsg,
              details: errObj
            });
          }

          if (
            eventName === SseResponseEventEnum.answer ||
            eventName === SseResponseEventEnum.fastAnswer
          ) {
            const choice = isPlainObject(parsed)
              ? (
                  parsed.choices as
                    | Array<{ delta?: Record<string, unknown>; finish_reason?: unknown }>
                    | undefined
                )?.[0]
              : undefined;
            const delta = choice?.delta;
            if (typeof delta?.content === 'string') {
              answerParts.push(delta.content);
            }
            if (typeof delta?.reasoning_content === 'string') {
              reasoningParts.push(delta.reasoning_content);
            }
            if (typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0) {
              finishReason = choice.finish_reason;
            }
            continue;
          }

          if (eventName === SseResponseEventEnum.flowNodeResponse) {
            nodeResponses.push(parsed);
            continue;
          }

          if (eventName === SseResponseEventEnum.flowResponses) {
            flowResponses = parsed;
            continue;
          }

          if (eventName === SseResponseEventEnum.updateVariables && isPlainObject(parsed)) {
            newVariables = parsed;
            continue;
          }

          if (eventName === SseResponseEventEnum.interactive && isPlainObject(parsed)) {
            interactive = parsed.interactive ?? parsed;
            continue;
          }

          if (eventName === SseResponseEventEnum.workflowDuration && isPlainObject(parsed)) {
            if (typeof parsed.durationSeconds === 'number') {
              durationSeconds = parsed.durationSeconds;
            }
            continue;
          }

          if (eventName === SseResponseEventEnum.chatTitle && isPlainObject(parsed)) {
            if (typeof parsed.title === 'string') {
              title = parsed.title;
            }
            continue;
          }

          if (
            (eventName === SseResponseEventEnum.toolCall ||
              eventName === SseResponseEventEnum.toolParams ||
              eventName === SseResponseEventEnum.toolResponse) &&
            isPlainObject(parsed) &&
            isPlainObject(parsed.tool)
          ) {
            const toolId = String(parsed.tool.id ?? sse.id ?? toolCallMap.size);
            const prev = toolCallMap.get(toolId) ?? {};
            toolCallMap.set(toolId, { ...prev, ...parsed.tool });
          }
        }

        const effectiveNodeResponses =
          nodeResponses.length > 0
            ? nodeResponses
            : Array.isArray(flowResponses)
              ? flowResponses
              : [];
        const answerText = answerParts.join('');
        const reasoningText = reasoningParts.join('');
        const toolCalls = [...toolCallMap.values()];

        if (!streamCompleted) {
          throw new CliApiError({
            message:
              'Agent chatTest stream ended before receiving completion signal ([DONE]); execution outcome is unknown.',
            hint: 'Retry the test or inspect server logs for stream interruption.',
            details: {
              appId,
              chatId: resolvedChatId,
              completed: false,
              partialAnswerText: answerText,
              executedNodeCount: effectiveNodeResponses.length
            }
          });
        }

        return createChangedResult({
          message: `Completed chat test on Agent "${resolvedWorkflow.appName}" (${appId})`,
          data: {
            appId,
            appName: resolvedWorkflow.appName,
            chatId: resolvedChatId,
            source: resolvedSource,
            completed: true,
            finishReason: finishReason ?? 'stop',
            answerText,
            ...(reasoningText ? { reasoningText } : {}),
            ...(title ? { title } : {}),
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
            ...(interactive !== undefined ? { interactive } : {}),
            ...(newVariables !== undefined ? { newVariables } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            executedNodeCount: effectiveNodeResponses.length,
            ...(detail
              ? {
                  nodeResponses: effectiveNodeResponses,
                  ...(flowResponses !== undefined ? { flowResponses } : {})
                }
              : {})
          }
        });
      })
  };
}
