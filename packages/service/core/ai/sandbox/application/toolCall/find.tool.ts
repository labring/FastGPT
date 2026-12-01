/**
 * 沙盒业务层：使用 ripgrep 的文件枚举能力按 glob 查找路径。
 */
import {
  DEFAULT_FIND_LIMIT,
  SANDBOX_TOOL_MAX_BYTES,
  SANDBOX_TOOL_MAX_LINES
} from '../../constants';
import z from 'zod';
import { shellQuote } from '@fastgpt/global/common/string/utils';
import { defineTool } from './type';
import { truncateSandboxToolOutput } from './utils';

const SandboxFindToolSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  limit: z.number().int().positive().max(5000).optional()
});

export const sandboxFindTool = defineTool({
  zodSchema: SandboxFindToolSchema,
  skipEnsureAvailable: true,
  execute: async ({ sandboxInstance, params, signal }) => {
    const limit = params.limit ?? DEFAULT_FIND_LIMIT;
    const searchPath = params.path ?? '.';
    const command = [
      `cd ${shellQuote(searchPath)}`,
      `rg --files --hidden --glob ${shellQuote(params.pattern)} -- . | head -n ${limit + 1}`
    ].join(' && ');
    // rg 文件枚举为纯只读查询，允许在未决瞬时超时自愈后安全重放。
    const result = await sandboxInstance.exec(command, {
      idempotent: true,
      ...(signal ? { signal } : {})
    });
    const paths = result.stdout
      .split('\n')
      .map((item) => item.trim().replace(/^\.\//, ''))
      .filter(Boolean);

    if (paths.length === 0) {
      if (result.stderr.trim()) throw new Error(result.stderr.trim());
      return { response: 'No files found matching pattern' };
    }

    const resultLimitReached = paths.length > limit;
    const output = truncateSandboxToolOutput({
      content: paths.slice(0, limit).join('\n'),
      direction: 'head'
    });
    const notices = [
      ...(resultLimitReached ? [`${limit} results limit reached`] : []),
      ...(output.truncated
        ? [
            output.truncatedBy === 'lines'
              ? `${SANDBOX_TOOL_MAX_LINES} lines limit reached`
              : `${SANDBOX_TOOL_MAX_BYTES} byte limit reached`
          ]
        : [])
    ];

    return {
      response: [output.content, notices.length > 0 ? `[${notices.join('. ')}]` : '']
        .filter(Boolean)
        .join('\n\n')
    };
  }
});
