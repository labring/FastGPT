import { describe, expect, it } from 'vitest';
import { legacyQuotePrompts, legacyQuoteTemplate } from '@fastgpt/global/core/ai/prompt/AIChat';

describe('旧节点的默认引用模板', () => {
  it('保留默认内容模板的占位符', () => {
    expect(legacyQuoteTemplate).toBe(`{
  "id": "{{id}}",
  "sourceName": "{{source}}",
  "updateTime": "{{updateTime}}",
  "content": "{{q}}\n{{a}}"
}
`);
  });

  it('User 包含问题，System 只包含引用说明和资料', () => {
    const system = legacyQuotePrompts.system;
    expect(system).toContain('- 使用与问题相同的语言回答。');
    expect(system).toContain('<Cites>\n{{quote}}\n</Cites>');
    expect(system).not.toContain('{{question}}');
    expect(legacyQuotePrompts.user).toBe(
      '<system-reminder>\n' + system + '\n</system-reminder>\n\n{{question}}'
    );
  });
});
