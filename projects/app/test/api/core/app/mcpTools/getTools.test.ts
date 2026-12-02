import handler from '@/pages/api/core/app/mcpTools/getTools';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

describe('POST /api/core/app/mcpTools/getTools', () => {
  it('rejects empty or invalid url at parseApiInput boundary instead of throwing Invalid URL from MCPClient', async () => {
    const user = await getUser('test-user-mcp-get-tools');

    for (const url of ['', '   ', 'not-a-valid-url']) {
      const res = await Call(handler, {
        auth: user,
        body: {
          url,
          headerSecret: {}
        }
      });

      expect(getZodParseErrorInputSource(res.error)).toEqual({ inputSource: 'body' });
      expect(String(res.error?.message || '')).not.toContain('Invalid URL');
    }
  });
});
