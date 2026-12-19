import { randomUUID } from 'node:crypto';
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { ChatSourceTypeEnum, chatSourceResponseOptions } from '@fastgpt/global/core/chat/constants';
import { SANDBOX_WRITE_FILE_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { isAuthorizedDatasetFileS3Key } from '../../../../../../../common/s3/sources/dataset/key';
import { getS3RawTextSource } from '../../../../../../../common/s3/sources/rawText';
import { authAppByTmbId } from '../../../../../../../support/permission/app/auth';
import { authDatasetByTmbId } from '../../../../../../../support/permission/dataset/auth';
import { isDisableSuperAdmin } from '../../../../../../../support/permission/dataset/disableSuperAdmin';
import { resolveReadableCollectionIds } from '../../../../../../../support/permission/collection/auth';
import { authOutLinkValid } from '../../../../../../../support/permission/publish/authLink';
import { checkToolResultModeration } from '../../../../../../plugin/moderation/modelInput';
import { runSandboxTools } from '../../../../../../ai/sandbox/application/toolCall';
import { getWorkflowResourceContext } from '../../../../context';
import { hasWorkflowResource } from '../../../../context/resource';
import { getDispatchModerationContext } from '../../../../utils/runtime';
import type { WorkflowAgentToolProviderContext } from '../../toolProvider/type';

const denied = 'Document export is unavailable. Search again or check document access.';
const maxBytes = 8 * 1024 * 1024;
const maxChunks = 8192;
const paramsSchema = z.object({ citationId: EntityIdStringSchema }).strict();

export const datasetSandboxExportTool: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'dataset_export_markdown',
    description:
      'If a search snippet is insufficient, export its document as Markdown to this sandbox. Use a citation id returned by dataset_search this turn. Read or search the returned relative path.',
    parameters: {
      type: 'object',
      properties: { citationId: { type: 'string' } },
      required: ['citationId'],
      additionalProperties: false
    }
  }
};

type Cite = { id: string; datasetId: string; collectionId: string };

/** 每个 Agent 节点执行持有独立引用表；历史、客户端输入、召回候选和审核改写的工具输出均不能授权导出。 */
export const createDatasetSandboxExport = ({
  context,
  datasetParams,
  signal
}: {
  context: WorkflowAgentToolProviderContext;
  datasetParams?: AppFormEditFormType['dataset'];
  signal?: AbortSignal;
}) => {
  const { sandboxClient, runningAppInfo, runningUserInfo } = context;
  const { teamId, tmbId, datasetExportSource: source } = runningUserInfo;
  if (
    !sandboxClient ||
    !datasetParams?.datasets?.length ||
    !source ||
    runningAppInfo?.sourceType !== ChatSourceTypeEnum.app ||
    runningAppInfo.isChildApp ||
    source.appId !== runningAppInfo.sourceId ||
    runningAppInfo.teamId !== teamId
  )
    return;
  const member = runningUserInfo.hasVerifiedMember === true && !runningUserInfo.isAnonymousVisitor;
  if (!member && (!source.share || !runningUserInfo.isAnonymousVisitor || datasetParams.authTmbId))
    return;
  const resourceContext = getWorkflowResourceContext();
  const selected = new Set(datasetParams.datasets.map((item) => String(item.datasetId)));
  const results = new Map<string, { digest: string; cites: Map<string, Cite> }>();
  const unavailable = () => {
    throw new Error(denied);
  };

  const authorize = async ({ id, datasetId, collectionId }: Cite) => {
    signal?.throwIfAborted();
    if (!selected.has(datasetId)) return unavailable();
    if (source.share) {
      const { appId, outLinkConfig: link } = await authOutLinkValid({
        shareId: source.share.shareId
      });
      if (
        String(appId) !== source.appId ||
        String(link.teamId) !== teamId ||
        String(link._id) !== source.share.id ||
        !link.showFullText ||
        !link.canDownloadSource ||
        (!member && !link.allowAnonymous)
      )
        return unavailable();
    } else {
      const access = chatSourceResponseOptions[ChatSourceTypeEnum.app];
      if (!access.showFullText || !access.canDownloadSource) return unavailable();
    }
    if (member) {
      await authAppByTmbId({
        appId: source.appId,
        tmbId,
        per: ReadPermissionVal,
        allowPendingLeave: false
      });
    } else {
      const app = await injectRepo(AppRepoToken).findActiveById({ id: source.appId });
      if (!app || String(app.teamId) !== teamId) return unavailable();
    }

    // 与检索一致：仅同团队版本快照的静态知识库可由应用授予访问；开启成员鉴权
    // 或动态引用时必须复核成员 ACL。匿名链接绝不能用发布者 tmbId 做成员鉴权。
    const snapshotGrant =
      !datasetParams.authTmbId &&
      resourceContext?.teamId === teamId &&
      hasWorkflowResource({ context: resourceContext, type: 'dataset', id: datasetId });
    if (snapshotGrant) {
      if (!(await injectRepo(DatasetRepoToken).existsActive({ id: datasetId, teamId })))
        return unavailable();
    } else {
      if (!member) return unavailable();
      const { dataset } = await authDatasetByTmbId({
        tmbId,
        datasetId,
        per: ReadPermissionVal,
        allowPendingLeave: false
      });
      const allowed = await resolveReadableCollectionIds({
        teamId,
        tmbId,
        datasetIds: [datasetId],
        ignoreTeamOwner: isDisableSuperAdmin(dataset.apiDatasetServer)
      });
      if (String(dataset.teamId) !== teamId || (allowed && !allowed.includes(collectionId)))
        return unavailable();
    }
    const [collection, quote] = await Promise.all([
      injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId, datasetId }),
      injectRepo(DatasetDataRepoToken).findQuoteDetailById({ id })
    ]);
    if (!collection || collection.forbid || quote?.collectionId !== collectionId)
      return unavailable();
    return collection;
  };

  const readDocument = async (cite: Cite, collection: Awaited<ReturnType<typeof authorize>>) => {
    // 只使用匹配本集合已发布内容指纹的解析缓存，不重新拉取外部 URL，不触发解析或计费。
    if (
      collection.fileId &&
      collection.hashRawText &&
      (collection.rawTextLength ?? Infinity) <= maxBytes &&
      isAuthorizedDatasetFileS3Key({ key: collection.fileId, datasetId: cite.datasetId })
    ) {
      const cache = await getS3RawTextSource().getRawTextBuffer({
        sourceId: collection.fileId,
        customPdfParse: collection.customPdfParse
      });
      if (cache?.text && hashStr(cache.text) === collection.hashRawText) {
        if (Buffer.byteLength(cache.text) > maxBytes)
          throw new Error('Document exceeds export limit.');
        return { content: cache.text, source: 'parsed_text' };
      }
    }
    const rows = injectRepo(DatasetDataRepoToken).iterateCollectionExportRows({
      teamId,
      datasetId: cite.datasetId,
      collectionId: cite.collectionId,
      limit: maxChunks + 1,
      signal
    });
    const chunks: string[] = [];
    let bytes = 0;
    for await (const { q, a } of rows) {
      const chunk = [q, a].filter(Boolean).join('\n');
      bytes += Buffer.byteLength(chunk) + (chunks.length ? 2 : 0);
      if (bytes > maxBytes || chunks.length >= maxChunks)
        throw new Error('Document exceeds export limit.');
      chunks.push(chunk);
    }
    const content = chunks.join('\n\n');
    if (!content.trim()) throw new Error('Document has no exportable text.');
    return { content, source: 'indexed_chunks' };
  };

  return {
    record(callId: string, response: string, quotes: Cite[]) {
      results.set(callId, {
        digest: hashStr(response),
        cites: new Map(
          quotes.map(({ id, datasetId, collectionId }) => [id, { id, datasetId, collectionId }])
        )
      });
    },
    async execute(args: string, messages: ChatCompletionMessageParam[]) {
      let cite: Cite | undefined;
      try {
        const { citationId } = paramsSchema.parse(JSON.parse(args));
        for (let i = messages.length - 1; i >= 0; i--) {
          const msg = messages[i];
          if (msg.role === 'user') break;
          if (msg.role !== 'tool' || typeof msg.content !== 'string') continue;
          const result = results.get(msg.tool_call_id);
          if (result?.cites.has(citationId) && hashStr(msg.content) === result.digest) {
            cite = result.cites.get(citationId);
            break;
          }
        }
        if (!cite) return { response: denied };
        const collection = await authorize(cite);
        const doc = await readDocument(cite, collection);
        if (
          (await checkToolResultModeration({
            response: doc.content,
            context: getDispatchModerationContext(context),
            signal
          })) !== doc.content
        )
          return { response: denied };
        const current = await authorize(cite);
        if (
          +current.updateTime !== +collection.updateTime ||
          current.hashRawText !== collection.hashRawText
        )
          return { response: denied };
        signal?.throwIfAborted();
        const path = `dataset-${randomUUID()}.md`;
        const write = await runSandboxTools({
          toolName: SANDBOX_WRITE_FILE_TOOL_NAME,
          args: JSON.stringify({ path, content: doc.content }),
          sandboxClient,
          signal
        });
        return {
          response: write.success
            ? JSON.stringify({ path, format: 'markdown', source: doc.source })
            : 'Unable to write Markdown to the sandbox.'
        };
      } catch (err) {
        // 权限、存储异常不回显底层标识或路径；超限/空文档提示均发生在鉴权之后。
        const message = err instanceof Error ? err.message : '';
        return {
          response: ['Document exceeds export limit.', 'Document has no exportable text.'].includes(
            message
          )
            ? message
            : denied
        };
      }
    }
  };
};
