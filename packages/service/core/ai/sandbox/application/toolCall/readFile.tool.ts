/**
 * 沙盒业务层：定义 sandbox 文件读取工具。
 *
 * 只描述工具参数和执行逻辑，运行态准备由 toolCall 编排层负责。
 */
import z from 'zod';
import { defineTool } from './type';
import { SANDBOX_TOOL_MAX_BYTES, SANDBOX_TOOL_MAX_LINES } from '../../constants';
import { throwIfSandboxToolAborted } from './utils';

const SandboxReadFileToolSchema = z
  .object({
    path: z.string(),
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    /** 超长单行 JSON 等场景按 0-based 字节偏移读取；与 offset/limit 的行模式互斥。 */
    byteOffset: z.number().int().nonnegative().optional(),
    byteLimit: z.number().int().positive().optional()
  })
  .strict()
  .refine(
    ({ offset, limit, byteOffset, byteLimit }) =>
      (offset === undefined && limit === undefined) ||
      (byteOffset === undefined && byteLimit === undefined),
    { message: 'offset/limit (line mode) and byteOffset/byteLimit (byte mode) cannot be mixed' }
  );

export const sandboxReadFileTool = defineTool({
  zodSchema: SandboxReadFileToolSchema,
  execute: async ({ sandboxInstance, params, signal }) => {
    throwIfSandboxToolAborted(signal);
    // 显式放开只读内置 Skill 等受控目录（如 /var/lib/fastgpt-runtime/skills）。
    const providerPath = sandboxInstance.resolveRuntimePath(params.path, {
      allowAbsolutePath: true,
      allowOutsideWorkspace: true
    });

    const readProviderFile = async (
      options: { range?: string; offset?: number; limit?: number },
      maxBytes: number
    ) => {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        const stream = sandboxInstance.opensandbox.readFileStream(providerPath, options);
        for await (const chunk of stream) {
          const remaining = maxBytes - totalBytes;
          if (remaining <= 0) break;
          if (chunk.byteLength >= remaining) {
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += remaining;
            break;
          }
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
        }
      } catch (error) {
        throw new Error(
          `Failed to read file: ${error instanceof Error && error.message ? error.message : params.path}`,
          { cause: error }
        );
      }
      return Buffer.concat(chunks, totalBytes);
    };

    // 单行 JSON 无法用行号翻页：按 byteOffset/byteLimit 返回可定位、可继续的字节窗口。
    if (params.byteOffset !== undefined || params.byteLimit !== undefined) {
      const byteOffset = params.byteOffset ?? 0;
      const byteLimit = Math.min(
        params.byteLimit ?? SANDBOX_TOOL_MAX_BYTES,
        SANDBOX_TOOL_MAX_BYTES
      );
      // 多读 3 字节只用于判断窗口末尾是否切断字符，以及补齐窗口末尾的完整字符；Range 不暴露给模型。
      const maxUtf8CharBytes = 4;
      const buffer = await readProviderFile(
        { range: `bytes=${byteOffset}-${byteOffset + byteLimit + maxUtf8CharBytes - 1}` },
        byteLimit + maxUtf8CharBytes
      );
      const isContinuationByte = (byte: number | undefined) =>
        byte !== undefined && (byte & 0xc0) === 0x80;

      // 窗口末尾若落在多字节 UTF-8 字符中间，回退到该字符首字节，让下一页从完整字符开始。
      let selectedEnd = Math.min(buffer.byteLength, byteLimit);
      while (selectedEnd > 0 && isContinuationByte(buffer[selectedEnd])) {
        selectedEnd -= 1;
      }
      if (selectedEnd === 0 && buffer.byteLength > 0 && !isContinuationByte(buffer[0])) {
        // byteLimit 小于首个字符时至少返回一个完整字符，避免提示在同一个空窗口上循环。
        const lead = buffer[0]!;
        const charLength = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        selectedEnd = Math.min(charLength, buffer.byteLength);
      }

      const selected = buffer.subarray(0, selectedEnd);
      const content = new TextDecoder('utf-8', { ignoreBOM: byteOffset > 0 }).decode(selected);

      if (selected.byteLength === 0) {
        return {
          response: `[File exists but has no content at or after byte offset ${byteOffset}: ${params.path}]`
        };
      }

      const endByte = byteOffset + selected.byteLength - 1;
      const hasMore = selectedEnd < buffer.byteLength;
      const notice = hasMore
        ? `[Showing bytes ${byteOffset}-${endByte} (${SANDBOX_TOOL_MAX_BYTES} byte limit). Use byteOffset=${endByte + 1} and byteLimit=${byteLimit} to continue.]`
        : '';
      return {
        response: [`[Bytes ${byteOffset}-${endByte} of ${params.path}]`, content, notice]
          .filter(Boolean)
          .join('\n\n')
      };
    }

    const startLine = params.offset ?? 1;
    const requestLimit = Math.min(params.limit ?? SANDBOX_TOOL_MAX_LINES, SANDBOX_TOOL_MAX_LINES);

    // 多请求 1 行探测是否有后续内容；原始字节超上限即断流（加行号后必超限，末行残片不会被输出）。
    const content = new TextDecoder('utf-8', { ignoreBOM: startLine > 1 }).decode(
      await readProviderFile(
        {
          offset: startLine,
          limit: requestLimit + 1
        },
        SANDBOX_TOOL_MAX_BYTES + 1
      )
    );
    if (content.length === 0) {
      return {
        response:
          startLine === 1
            ? `[File exists but is empty: ${params.path}]`
            : `[File exists but has no content at or after offset ${startLine}: ${params.path}]`
      };
    }

    const lines = content.split('\n');
    const maxLines = Math.min(lines.length, requestLimit);
    const outputLines: string[] = [];
    let outputBytes = 0;
    for (let i = 0; i < maxLines; i += 1) {
      const formatted = `${startLine + i}→${lines[i]}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outputLines.length > 0 ? 1 : 0);
      if (outputBytes + lineBytes > SANDBOX_TOOL_MAX_BYTES) break;
      outputLines.push(formatted);
      outputBytes += lineBytes;
    }

    if (outputLines.length === 0) {
      return {
        response: `[Line ${startLine} exceeds ${SANDBOX_TOOL_MAX_BYTES} byte limit. Use sandbox_shell: sed -n '${startLine}p' ${params.path} | head -c ${SANDBOX_TOOL_MAX_BYTES}]`
      };
    }

    const endLine = startLine + outputLines.length - 1;
    const notice =
      outputLines.length < lines.length
        ? `[Showing lines ${startLine}-${endLine}${outputLines.length < maxLines ? ` (${SANDBOX_TOOL_MAX_BYTES} byte limit)` : ''}. Use offset=${endLine + 1} to continue.]`
        : '';

    return {
      response: [outputLines.join('\n'), notice].filter(Boolean).join('\n\n')
    };
  }
});
