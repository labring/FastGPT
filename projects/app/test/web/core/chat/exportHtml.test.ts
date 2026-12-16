import { describe, expect, it } from 'vitest';
import { renderChatHistoryHtml } from '../../../../src/web/core/chat/constants';

describe('renderChatHistoryHtml', () => {
  it('preserves dollar replacement patterns in exported chat content', () => {
    const content = '<div class="chat-item">literal $& $$ $\' $` content</div>';
    const html = renderChatHistoryHtml(content);

    expect(html).toContain(content);
    expect(html).not.toContain('{{CHAT_CONTENT}}');
  });

  it('inserts content only at the template placeholder', () => {
    const content = '<div class="chat-item">window.pattern = "$&"</div>';
    const html = renderChatHistoryHtml(content);

    expect(html.match(/<\/html>/g)).toHaveLength(1);
    expect(html).toContain(content);
  });
});
