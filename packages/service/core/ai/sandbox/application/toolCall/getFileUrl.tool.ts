/**
 * 沙盒业务层：定义 sandbox 文件临时下载链接工具。
 *
 * 校验 workspace 文件存在后签发短期只读预览链接，不复制文件内容。
 */
import z from 'zod';
import path from 'path';
import { defineTool } from './type';
import { ensureSandboxAvailableWithSignal, throwIfSandboxToolAborted } from './utils';
import {
  buildSandboxPreviewFileUrl,
  createSandboxPreviewSession,
  getCurrentSandboxPreviewMode,
  resolveSandboxPreviewPath
} from '../preview';
import type { ChatCompletionToolMessageContentPart } from '@fastgpt/global/core/ai/llm/type';
import { providerImageFileType } from '@fastgpt/global/common/file/constants';

const SandboxGetFileUrlToolSchema = z.object({
  paths: z.array(z.string())
});

/** 只有主流视觉模型能消费的栅格格式才附加 image_url part，其余文件只保留文本链接。 */
const providerImageFileTypes = providerImageFileType.split(',').map((item) => item.trim());

const isProviderImageFilePath = (filePath: string) => {
  const extension = `.${path.posix.extname(filePath).slice(1).toLowerCase()}`;
  return extension !== '.' && providerImageFileTypes.includes(extension);
};

export const sandboxGetFileUrlTool = defineTool({
  zodSchema: SandboxGetFileUrlToolSchema,
  skipEnsureAvailable: true,
  execute: async ({ sandboxInstance, params, signal }) => {
    const previewMode = getCurrentSandboxPreviewMode();
    if (previewMode === 'disabled') {
      return {
        response: 'Sandbox file URL tool is disabled because preview URL is not configured.'
      };
    }

    if (params.paths.length === 0) {
      return { response: '[]' };
    }

    const sandboxId = sandboxInstance.getSandboxId();
    const { sourceType, sourceId, userId, chatId } = sandboxInstance.getContext();

    if (!sourceId || userId === undefined || !chatId) {
      return { response: 'Sandbox file preview context is not available.' };
    }

    await ensureSandboxAvailableWithSignal({ sandboxInstance, signal });

    const files = params.paths.map((inputPath) =>
      resolveSandboxPreviewPath(
        sandboxInstance.resolveRuntimePath(inputPath, { allowAbsolutePath: true })
      )
    );
    const fileInfoMap = await sandboxInstance.opensandbox.getFileInfo(
      files.map(({ providerPath }) => providerPath)
    );
    for (const { providerPath } of files) {
      const fileInfo = fileInfoMap.get(providerPath);
      if (!fileInfo || fileInfo.isDirectory) {
        throw new Error(`Sandbox preview file not found: ${providerPath}`);
      }
    }

    throwIfSandboxToolAborted(signal);

    const isDownloadOnly = previewMode === 'download';
    const sessionId = await createSandboxPreviewSession({
      sandboxId,
      sourceType,
      sourceId,
      userId,
      chatId,
      ...(isDownloadOnly ? { downloadOnly: true } : {})
    });
    const result = files.map(({ relativePath }) => ({
      fileUrl: buildSandboxPreviewFileUrl({
        sessionId,
        relativePath
      }),
      filename: path.posix.basename(relativePath)
    }));

    const response = JSON.stringify(
      isDownloadOnly
        ? {
            mode: 'download',
            notice:
              'These URLs force attachment download (Content-Disposition: attachment). Share them as download links only (e.g. [filename](url)); do not use them for inline HTML preview or Markdown image embedding (![img](url)).',
            files: result
          }
        : result
    );

    // content 必须以承载原 response 的 text part 打头（保留全部文件的 filename/fileUrl，
    // 供下一轮压缩与展示使用），图片文件再以 image_url part 追加作为视觉输入。
    const content: ChatCompletionToolMessageContentPart[] = [
      { type: 'text', text: response },
      ...result
        .filter(({ filename }) => isProviderImageFilePath(filename))
        .map<ChatCompletionToolMessageContentPart>(({ fileUrl }) => ({
          type: 'image_url',
          image_url: { url: fileUrl }
        }))
    ];

    return {
      response,
      content
    };
  }
});
