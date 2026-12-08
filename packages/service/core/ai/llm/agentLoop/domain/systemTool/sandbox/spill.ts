/**
 * 沙盒业务层：把被结构摘要替换掉的工具原始响应落盘，并把可读路径交还给模型。
 *
 * 只负责一次写入与结果描述，不创建或恢复沙盒实例；沙盒不可用或写入失败时返回错误描述，
 * 由调用方决定如何在压缩结果里提示。
 */
import type { OpenSandboxClient } from '../../../../../sandbox/infrastructure/opensandbox/opensandbox';

/** 落盘结果：成功时给路径，失败时给可读原因。 */
export type ToolResponseSpillResult = { path: string } | { error: string };

/** 本模块只依赖沙盒的两项文件能力，收窄接口便于调用方注入。 */
export type SandboxSpillWriter = Pick<OpenSandboxClient, 'writeFiles' | 'createDirectories'>;

/** 落盘目录：固定在沙盒工作区根下的结果目录，便于模型按名读取。 */
const SPILL_DIRECTORY = '.fastgpt/tool-results';

/** 只保留文件名安全字符；点号也一并替换，避免 `..` 变成上级目录。 */
const toSafeFileName = (callId: string) =>
  callId.replace(/[^\w-]/g, '_').slice(0, 80) || 'tool-response';

/**
 * 把一次工具原始响应写入沙盒，返回模型可读取的路径。
 *
 * 写入前先建父目录；写入失败不抛出，让压缩流程继续，只把失败原因带回。
 */
export const spillToolResponseToSandbox = async ({
  sandbox,
  callId,
  content
}: {
  sandbox: SandboxSpillWriter;
  callId: string;
  content: string;
}): Promise<ToolResponseSpillResult> => {
  const path = `${SPILL_DIRECTORY}/${toSafeFileName(callId)}.json`;

  try {
    await sandbox.createDirectories([SPILL_DIRECTORY]);
    const [result] = await sandbox.writeFiles([{ path, data: content }]);
    if (!result || result.error) {
      return {
        error: result?.error?.message ?? 'unknown write error'
      };
    }
    return { path };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error)
    };
  }
};