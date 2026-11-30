/**
 * 沙盒业务层：列出目录条目并输出稳定的纯文本列表。
 */
import { DEFAULT_LS_LIMIT, SANDBOX_TOOL_MAX_BYTES, SANDBOX_TOOL_MAX_LINES } from '../../constants';
import z from 'zod';
import { defineTool } from './type';
import { throwIfSandboxToolAborted, truncateSandboxToolOutput } from './utils';

const SandboxLsToolSchema = z.object({
  path: z.string().optional(),
  limit: z.number().int().positive().max(5000).optional()
});

export const sandboxLsTool = defineTool({
  zodSchema: SandboxLsToolSchema,
  execute: async ({ sandboxInstance, params, signal }) => {
    throwIfSandboxToolAborted(signal);
    const limit = params.limit ?? DEFAULT_LS_LIMIT;
    // 允许列出内置 Skill 等只读运行目录。
    const providerPath = sandboxInstance.resolveRuntimePath(params.path, {
      allowAbsolutePath: true,
      allowOutsideWorkspace: true
    });
    const entries = await sandboxInstance.opensandbox.listDirectory(providerPath);
    const results = entries
      .map((entry) => `${entry.name}${entry.isDirectory ? '/' : ''}`)
      .sort((a, b) => a.localeCompare(b));

    if (results.length === 0) return { response: '(empty directory)' };

    const entryLimitReached = results.length > limit;
    const output = truncateSandboxToolOutput({
      content: results.slice(0, limit).join('\n'),
      direction: 'head'
    });
    const notices = [
      ...(entryLimitReached
        ? [`${limit} entries limit reached. Use limit=${Math.min(limit * 2, 5000)} for more`]
        : []),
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
