import { createHash, randomBytes } from 'node:crypto';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { ExternalSourceType } from '@fastgpt/global/core/dataset/type';
import type { ExternalDatasetChunkType } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { InternalSearchDataResponseItemType } from '../../../common/response/externalQuote';

/**
 * 为外部知识库分块生成带知识库身份隔离、长度固定（29 字符）且对 Markdown `[id](CITE)` 安全的稳定引用 ID：
 * - 同一知识库、同一文档内相同 `rawChunkId` 映射为同一 ID，保留库内去重语义；
 * - 不同外部知识库返回相同 `rawChunkId`（如 `"1"`）时互不冲突，避免多节点引用合并丢块或预览串台；
 * - 仅含 `[a-z0-9-]`，避免破坏 Markdown 语法并可由流式引用过滤器完整识别。
 */
const buildExternalDatasetChunkId = ({
  datasetId,
  documentId,
  rawChunkId
}: {
  datasetId: string;
  documentId?: string;
  rawChunkId?: string;
}): string => {
  const datasetDigest = createHash('sha256').update(datasetId).digest('hex').slice(0, 8);
  const chunkDigest = rawChunkId
    ? createHash('sha256')
        .update(JSON.stringify([documentId, rawChunkId]))
        .digest('hex')
        .slice(0, 16)
    : randomBytes(8).toString('hex');
  return `ext-${datasetDigest}-${chunkDigest}`;
};

/** 将插件返回的标准化分块映射为 FastGPT `SearchDataResponseItemType`；上游无分时绝不伪造分数。 */
export const normalizeExternalDatasetChunks = ({
  chunks,
  datasetId,
  datasetName,
  supportsGetDocument = false,
  supportsGetChunks = false,
  pluginName,
  externalTargetFingerprint
}: {
  chunks: ExternalDatasetChunkType[];
  datasetId: string;
  datasetName: string;
  supportsGetDocument?: boolean;
  supportsGetChunks?: boolean;
  pluginName?: ExternalSourceType['pluginName'];
  externalTargetFingerprint?: string;
}): InternalSearchDataResponseItemType[] => {
  const now = new Date();
  return chunks
    .filter((chunk) => typeof chunk.content === 'string' && chunk.content.trim().length > 0)
    .map((chunk, idx) => {
      const rawChunkId = chunk.id?.trim() || undefined;
      const documentId = chunk.documentId?.trim() || undefined;
      const getDocument = Boolean(
        supportsGetDocument && documentId && chunk.capabilities?.getDocument !== false
      );
      const getChunks = Boolean(
        supportsGetChunks && rawChunkId && chunk.capabilities?.getChunks !== false
      );
      const sourceName = chunk.sourceName?.trim() || chunk.title?.trim() || datasetName;
      const safeSourceUrl =
        chunk.sourceUrl && isValidHttpUrl(chunk.sourceUrl) ? chunk.sourceUrl.trim() : undefined;
      // 仅在上游返回正数有效分时透传（如 Dify 经济/倒排模式会返回 0，视为无分数不展示假 0.0000）
      const score =
        typeof chunk.score === 'number' && Number.isFinite(chunk.score) && chunk.score > 0
          ? [{ type: SearchScoreTypeEnum.embedding, value: chunk.score, index: idx }]
          : [];
      return {
        id: buildExternalDatasetChunkId({ datasetId, documentId, rawChunkId }),
        q: chunk.content,
        a: '',
        datasetId,
        collectionId: `external:${datasetId}:${documentId ?? sourceName}`,
        sourceName,
        externalSource: {
          ...(documentId ? { documentId } : {}),
          ...(rawChunkId ? { chunkId: rawChunkId } : {}),
          ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
          ...(pluginName ? { pluginName } : {}),
          capabilities: { getDocument, getChunks }
        },
        chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : idx,
        updateTime: now,
        score,
        ...(externalTargetFingerprint ? { externalTargetFingerprint } : {}),
        ...(chunk.metadata ? { metadata: chunk.metadata } : {})
      };
    });
};
