import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import {
  buildQuoteContent,
  buildQuotePrompt,
  legacyQuotePrompts,
  legacyQuoteTemplate
} from '@fastgpt/global/core/ai/prompt/AIChat';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getDatasetMediaEmbedPrompt } from '@fastgpt/global/core/ai/prompt/dataset.const';
import {
  formatMediaChunkContextText,
  parseDatasetDataMediaMeta,
  resolveQuoteMediaType
} from '@fastgpt/global/core/dataset/utils';
import {
  type AiChatQuoteSettingsType,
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
  quoteSettings,
  aiChatQuoteRole,
  datasetQuotePrompt,
  userChatInput,
  useDatasetQuote
}: {
  quoteQA: ChatProps['params']['quoteQA'];
  model: LLMModelDataType;
  quoteSettings?: AiChatQuoteSettingsType;
  /** @deprecated 旧节点自定义引用内容。 */
  quoteTemplate?: string;
  userChatInput: string;
  /** @deprecated 旧节点引用角色。 */
  aiChatQuoteRole?: AiChatQuoteRoleType;
  /** @deprecated 旧节点自定义引用提示词。 */
  datasetQuotePrompt?: string | null;
  useDatasetQuote: boolean;
}) => {
  if (!useDatasetQuote) return { userInput: userChatInput, systemPrompt: '' };

  const items = await filterSearchResultsByMaxChars(quoteQA, model.config.quoteMaxToken);
  /** @deprecated 仅旧模板需要展开变量和同义词映射。 */
  const template = quoteSettings ? '' : quoteTemplate || legacyQuoteTemplate;
  const strippedQuoteTemplate =
    template &&
    template
      .replace(/,?\s*"synonymMappings":\s*\{\{synonymMappings\}\}/, '')
      .replace(/\s*<SynonymMappings>\s*\{\{synonymMappings\}\}\s*<\/SynonymMappings>/, '');

  const quote = items
    .map((item, index) => {
      const content = {
        id: item.id,
        q: formatMediaChunkContextText({ q: item.q, metadata: item.metadata }),
        a: item.a || '',
        updateTime: formatTime2YMDHM(item.updateTime),
        source: item.sourceName
      };
      if (!template) return buildQuoteContent(content).trim();

      /** @deprecated 仅旧模板支持自定义变量。 */
      const synonymMappings = serviceEnv.DATASET_SYNONYM_ENABLED ? item.synonymMappings : undefined;
      const effectiveTemplate = synonymMappings === undefined ? strippedQuoteTemplate : template;
      const variables: Record<string, string | number> = {
        ...content,
        sourceId: String(item.sourceId || ''),
        index: index + 1,
        synonymMappings: JSON.stringify(synonymMappings ?? {})
      };
      return effectiveTemplate
        .replace(/\{\{([^}]+)\}\}/g, (placeholder, key: string) =>
          Object.hasOwn(variables, key) ? String(variables[key]) : placeholder
        )
        .trim();
    })
    .join('\n------\n');

  const mediaCites = items.flatMap((item) => {
    if (!parseDatasetDataMediaMeta(item.metadata)) return [];
    const mediaType = resolveQuoteMediaType({
      collectionType: item.collectionType,
      sourceId: item.sourceId,
      sourceName: item.sourceName,
      hasMediaMeta: true
    });
    return mediaType ? [{ id: item.id, mediaType, sourceName: item.sourceName }] : [];
  });
  const mediaEmbedAppendix =
    mediaCites.length > 0
      ? `\n\n${getDatasetMediaEmbedPrompt(mediaCites, quoteSettings?.showCite)}`
      : '';

  if (quoteSettings) {
    return {
      userInput:
        userChatInput || quote
          ? buildQuotePrompt({
              ...quoteSettings,
              quote,
              question: userChatInput,
              mediaEmbedAppendix
            })
          : '',
      systemPrompt: ''
    };
  }

  /** @deprecated 旧节点保留原角色、模板变量和空输入语义。 */
  const role = datasetQuotePrompt?.includes('{{question}}')
    ? 'user'
    : resolveAiChatQuoteRole(aiChatQuoteRole);
  if (role === 'user' && !datasetQuotePrompt && !userChatInput && !quote) {
    return { userInput: '', systemPrompt: '' };
  }
  const baseQuotePromptTemplate = datasetQuotePrompt || legacyQuotePrompts[role];
  const prompt = mediaEmbedAppendix
    ? baseQuotePromptTemplate.includes('</system-reminder>')
      ? baseQuotePromptTemplate.replace(
          '</system-reminder>',
          `${mediaEmbedAppendix}\n</system-reminder>`
        )
      : baseQuotePromptTemplate.includes('{{question}}')
        ? baseQuotePromptTemplate.replace('{{question}}', `${mediaEmbedAppendix}\n\n{{question}}`)
        : `${baseQuotePromptTemplate}${mediaEmbedAppendix}`
    : baseQuotePromptTemplate;
  const content = prompt.replace(/\{\{(quote|question)\}\}/g, (_, key: string) =>
    key === 'quote' ? quote : userChatInput
  );
  return role === 'user'
    ? { userInput: content, systemPrompt: '' }
    : { userInput: userChatInput, systemPrompt: content };
};
