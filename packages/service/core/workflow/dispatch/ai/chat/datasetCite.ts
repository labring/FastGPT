import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { getQuotePrompt } from '@fastgpt/global/core/ai/prompt/AIChat';
import { getDatasetMediaEmbedPrompt } from '@fastgpt/global/core/ai/prompt/dataset.const';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import {
  formatMediaChunkContextText,
  parseDatasetDataMediaMeta,
  resolveQuoteMediaType
} from '@fastgpt/global/core/dataset/utils';
import {
  DEFAULT_AI_CHAT_QUOTE_ROLE,
  resolveAiChatQuoteRole,
  type AiChatQuoteRoleType
} from '@fastgpt/global/core/workflow/template/system/aiChat/type';
import { serviceEnv } from '../../../../../env';
import { filterSearchResultsByMaxChars } from '../../../utils';
import type { ChatProps } from './type';

/**
 * 根据知识库引用配置生成用户问题和系统提示中的引用上下文。
 */
export const getDatasetCiteData = async ({
  quoteQA = [],
  model,
  quoteTemplate,
  aiChatQuoteRole = DEFAULT_AI_CHAT_QUOTE_ROLE,
  datasetQuotePrompt = '',
  userChatInput,
  version,
  useDatasetQuote
}: {
  quoteQA: ChatProps['params']['quoteQA'];
  model: LLMModelDataType;
  quoteTemplate: string;

  userChatInput: string;
  aiChatQuoteRole?: AiChatQuoteRoleType;
  datasetQuotePrompt?: string;
  version?: string;
  useDatasetQuote: boolean;
}) => {
  // 缺少可靠映射时省略标准内容模板的映射字段；不回退已保存的模板及其静态说明。
  const strippedQuoteTemplate = quoteTemplate
    .replace(/,?\s*"synonymMappings":\s*\{\{synonymMappings\}\}/, '')
    .replace(/\s*<SynonymMappings>\s*\{\{synonymMappings\}\}\s*<\/SynonymMappings>/, '');

  const getValue = ({ item, index }: { item: SearchDataResponseItemType; index: number }) => {
    const synonymMappings = serviceEnv.DATASET_SYNONYM_ENABLED ? item.synonymMappings : undefined;
    const effectiveTemplate = synonymMappings === undefined ? strippedQuoteTemplate : quoteTemplate;
    const variables: Record<string, string | number> = {
      id: item.id,
      q: formatMediaChunkContextText({ q: item.q, metadata: item.metadata }),
      a: item.a || '',
      updateTime: formatTime2YMDHM(item.updateTime),
      source: item.sourceName,
      sourceId: String(item.sourceId || ''),
      index: index + 1,
      synonymMappings: JSON.stringify(synonymMappings ?? {})
    };
    return effectiveTemplate.replace(/\{\{([^}]+)\}\}/g, (placeholder, key: string) =>
      Object.hasOwn(variables, key) ? String(variables[key]) : placeholder
    );
  };

  // 按模型引用上限裁剪知识库引用，避免引用内容挤占对话上下文。
  const filterQuoteQA = useDatasetQuote
    ? await filterSearchResultsByMaxChars(quoteQA, model.config.quoteMaxToken)
    : [];

  const mediaCites = filterQuoteQA
    .map((item) => {
      const mediaMeta = parseDatasetDataMediaMeta(item.metadata);
      if (!mediaMeta) return null;
      const mediaType = resolveQuoteMediaType({
        collectionType: item.collectionType,
        sourceId: item.sourceId,
        sourceName: item.sourceName,
        hasMediaMeta: true
      });
      if (!mediaType) return null;
      return {
        id: item.id,
        mediaType,
        sourceName: item.sourceName
      };
    })
    .filter((item): item is { id: string; mediaType: 'audio' | 'video'; sourceName: string } =>
      Boolean(item)
    );

  const datasetQuoteText =
    filterQuoteQA.length > 0
      ? `${filterQuoteQA.map((item, index) => getValue({ item, index }).trim()).join('\n------\n')}`
      : '';

  // Prompt 显式包含问题时必须放到 user role，避免 system prompt 无法承载用户问题变量。
  const quoteRole =
    resolveAiChatQuoteRole(aiChatQuoteRole) === 'user' ||
    datasetQuotePrompt.includes('{{question}}')
      ? 'user'
      : 'system';

  const defaultQuotePrompt = getQuotePrompt(version, quoteRole);

  const baseQuotePromptTemplate = datasetQuotePrompt || defaultQuotePrompt;
  // 仅当本次引用包含音视频分块时，动态追加文中按需嵌入音视频片段规则（纯文本知识库零额外 token）。
  const mediaEmbedAppendix =
    mediaCites.length > 0 ? `\n\n${getDatasetMediaEmbedPrompt(mediaCites)}` : '';
  const datasetQuotePromptTemplate = mediaEmbedAppendix
    ? baseQuotePromptTemplate.includes('</system-reminder>')
      ? baseQuotePromptTemplate.replace(
          '</system-reminder>',
          `${mediaEmbedAppendix}\n</system-reminder>`
        )
      : baseQuotePromptTemplate.includes('{{question}}')
        ? baseQuotePromptTemplate.replace('{{question}}', `${mediaEmbedAppendix}\n\n{{question}}`)
        : `${baseQuotePromptTemplate}${mediaEmbedAppendix}`
    : baseQuotePromptTemplate;

  // 内置默认 User 模板在问题与引用均为空时不注入纯固定提醒文案，避免掩盖空输入或污染纯附件请求；
  // 自定义模板可能包含工作流已展开的变量正文，保持原有渲染语义。
  const shouldRenderUserQuotePrompt =
    useDatasetQuote &&
    quoteRole === 'user' &&
    (Boolean(datasetQuotePrompt) || Boolean(userChatInput) || Boolean(datasetQuoteText));

  const replaceInputValue = shouldRenderUserQuotePrompt
    ? datasetQuotePromptTemplate.replace(/\{\{(quote|question)\}\}/g, (_, key: string) =>
        key === 'quote' ? datasetQuoteText : userChatInput
      )
    : userChatInput;

  const systemPrompt =
    useDatasetQuote && quoteRole === 'system'
      ? datasetQuotePromptTemplate.replace(/\{\{quote\}\}/g, () => datasetQuoteText)
      : '';

  return {
    userInput: replaceInputValue,
    systemPrompt
  };
};
