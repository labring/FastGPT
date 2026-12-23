/* v8 ignore file */
import {
  type AiChatQuoteSettingsType,
  DEFAULT_QUOTE_REPLY_LANGUAGE
} from '../../workflow/template/system/aiChat/type';

const citationRules = `同时，为了使回答结果更加可信并且可追溯，你需要在每段话结尾添加引用标记，标识参考了哪些内容。

## 追溯展示规则

- 使用 [id](CITE) 的格式来引用 <Cites></Cites> 中的知识，其中 CITE 是固定常量, id 为引文中的 id。
- 在 **每段话结尾** 自然地整合引用。例如: "Nginx是一款轻量级的Web服务器、反向代理服务器[67e517e74767063e882d6861](CITE)。"。
- 每段话**至少包含一个引用**，多个引用时按顺序排列，例如："Nginx是一款轻量级的Web服务器、反向代理服务器[67e517e74767063e882d6861](CITE)[67e517e74767063e882d6862](CITE)。\n 它的特点是非常轻量[67e517e74767063e882d6863](CITE)。"
- 不要把示例作为知识点。
- 不要伪造 id，返回的 id 必须都存在 <Cites></Cites> 中！`;

const buildQuoteInstructions = ({
  quote,
  replyLanguage,
  showCite,
  additionalRules
}: AiChatQuoteSettingsType & { quote: string }) => {
  const rules = additionalRules?.trim();
  return `## 任务描述
你是一个知识库回答助手，可以使用 <Cites></Cites> 中的内容作为你本次回答的参考。
${showCite ? citationRules : '不要输出引用角标。'}

## 通用规则

- 如果你不清楚答案，你需要澄清。
- 保持答案与 <Cites></Cites> 中描述的一致。但是要避免提及你是从 <Cites></Cites> 获取的知识。
- 使用 Markdown 语法优化回答格式。尤其是图片、表格、序列号等内容，需严格完整输出。
- 如果有合适的图片作为回答，则必须输出图片。输出图片时，仅需输出图片的 url，不要输出图片描述，例如：![](url)。
- 使用${replyLanguage}回答。${rules ? `\n\n## 补充规则\n${rules}` : ''}

<Cites>
${quote}
</Cites>`;
};

/** 补充规则、引用和问题按原文拼接，不解析其中的占位符。 */
export const buildQuotePrompt = ({
  question,
  mediaEmbedAppendix = '',
  ...settings
}: AiChatQuoteSettingsType & { quote: string; question: string; mediaEmbedAppendix?: string }) =>
  `<system-reminder>
${buildQuoteInstructions(settings)}${mediaEmbedAppendix}
</system-reminder>

${question}`;

export const buildQuoteContent = ({
  id,
  source,
  updateTime,
  q,
  a
}: {
  id: string;
  source: string;
  updateTime: string;
  q: string;
  a: string;
}) => `{
  "id": "${id}",
  "sourceName": "${source}",
  "updateTime": "${updateTime}",
  "content": "${q}\n${a}"
}
`;

/** @deprecated 旧节点的内容模板使用变量占位。 */
export const legacyQuoteTemplate = buildQuoteContent({
  id: '{{id}}',
  source: '{{source}}',
  updateTime: '{{updateTime}}',
  q: '{{q}}',
  a: '{{a}}'
});

/** @deprecated 仅旧节点使用带占位符的默认提示词。 */
const legacySettings = {
  quote: '{{quote}}',
  replyLanguage: DEFAULT_QUOTE_REPLY_LANGUAGE,
  showCite: true
} as const;

/** @deprecated 旧节点的 System 消息不包含用户问题。 */
export const legacyQuotePrompts = {
  user: buildQuotePrompt({ ...legacySettings, question: '{{question}}' }),
  system: buildQuoteInstructions(legacySettings)
};
