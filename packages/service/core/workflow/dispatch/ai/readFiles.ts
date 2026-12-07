import { getErrText } from '@fastgpt/global/common/error/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { getFileContentByUrl } from '../../../chat/fileContext';
import { STOPPED_TOOL_RESPONSE_TEXT } from '../../../../common/system/abort';
import { getWorkflowFileContext } from '../context';
import { AgentNodeResponseDisplay } from './agentLoopCore/domain/constants';

export type WorkflowReadFileItem = {
  name?: string;
  url: string;
};

type DispatchWorkflowReadFilesParams = {
  files: WorkflowReadFileItem[];
  teamId: string;
  tmbId: string;
  customPdfParse?: boolean;
  usageId?: string;
  maxFileAmount: number;
  /** 业务入口可在解析及缓存读取前追加文件归属校验，失败按单文件错误返回。 */
  validateFile?: (file: WorkflowReadFileItem) => Promise<void>;
  signal?: AbortSignal;
};

/**
 * 通过 Workflow 文件上下文批量解析模型提交的 URL。
 *
 * Context 命中的 URL 读取已授权私有对象；其余绝对 URL 作为运行期动态外链读取，
 * 不应用上传文件域名白名单，但仍保留 HTTP(S)、SSRF、重定向和文件大小限制。
 * 每次调用只读取前 maxFileAmount 个文件，并以固定 5 并发执行，避免模型参数放大资源占用。
 * 单文件失败不会中断同批其他文件，ToolCall 和 Agent 共用相同 JSON 与节点响应语义。
 */
export const dispatchWorkflowReadFiles = async ({
  files,
  teamId,
  tmbId,
  customPdfParse,
  usageId,
  maxFileAmount,
  validateFile,
  signal
}: DispatchWorkflowReadFilesParams) => {
  const usages: ChatNodeUsageType[] = [];
  const readFilesResult = await batchRun({
    arr: files.slice(0, maxFileAmount),
    fn: async ({ url, name: inputName }) => {
      if (signal?.aborted) {
        return {
          url,
          name: inputName ?? url,
          content: '',
          error: STOPPED_TOOL_RESPONSE_TEXT
        };
      }
      try {
        await validateFile?.({ url, name: inputName });
        const { name, content } = await getFileContentByUrl({
          url,
          teamId,
          tmbId,
          customPdfParse,
          usageId,
          fileContext: getWorkflowFileContext(),
          validateExternalUrlDomain: false,
          // 只收集并返回给运行时，统一由 read_files 节点落账，避免底层解析器重复收费。
          onPdfParseUsage: (usage) => usages.push(usage),
          signal
        });

        const resolvedName = inputName ?? name;

        return {
          url,
          name: resolvedName,
          content
        };
      } catch (error) {
        return {
          url,
          name: inputName ?? url,
          content: '',
          error: signal?.aborted ? STOPPED_TOOL_RESPONSE_TEXT : getErrText(error, 'Load file error')
        };
      }
    },
    batchSize: 5
  });
  const toolResponse = readFilesResult.map((item) =>
    'error' in item
      ? { name: item.name, content: item.content, error: item.error }
      : { name: item.name, content: item.content }
  );

  return {
    response: JSON.stringify(toolResponse),
    usages,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.readFiles,
      moduleName: i18nT('chat:read_file'),
      moduleLogo: AgentNodeResponseDisplay.readFile.moduleLogo,
      readFiles: readFilesResult.map(({ name, url }) => ({ name, url }))
    }
  };
};
