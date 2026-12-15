/**
 * 沙盒业务层：编排 sandbox tool 调用。
 *
 * 负责工具参数校验、运行态 sandbox 准备和工具执行，不直接暴露给外部业务调用。
 */
import {
  SANDBOX_EDIT_FILE_TOOL_NAME,
  SANDBOX_FIND_TOOL_NAME,
  SANDBOX_GET_FILE_URL_TOOL_NAME,
  SANDBOX_GREP_TOOL_NAME,
  SANDBOX_LS_TOOL_NAME,
  SANDBOX_READ_FILE_TOOL_NAME,
  SANDBOX_SHELL_TOOL_NAME,
  SANDBOX_WRITE_FILE_TOOL_NAME,
  sandboxToolMap
} from '@fastgpt/global/core/ai/sandbox/tools';
import { SANDBOX_USER_FILES_PATH } from '@fastgpt/global/core/ai/sandbox/constants';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { sandboxEditFileTool } from './editFile.tool';
import { sandboxFindTool } from './find.tool';
import { sandboxGetFileUrlTool } from './getFileUrl.tool';
import { sandboxGrepTool } from './grep.tool';
import { sandboxLsTool } from './ls.tool';
import { sandboxReadFileTool } from './readFile.tool';
import { sandboxShellTool } from './shell.tool';
import { sandboxWriteFileTool } from './writeFile.tool';
import { type SandboxClient } from '../runtime/client';
import { prepareAgentSandboxRuntime } from '../runtime';
import { parseJsonArgs } from '../../../utils';
import { writeUrlFilesToSandbox, type SandboxInputFileReader } from '../file';
import {
  preparePackageMirrors,
  prepareSandbox,
  prepareWorkDirectory,
  type SandboxPrepareContext,
  type SandboxPrepareStep
} from '../runtime/prepare';
import { runSandboxEntrypoint } from '../runtime/entrypoint';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  allocateSandboxInputFiles,
  buildSandboxInputFileScopeKey,
  getSandboxInputFileNameAllocation,
  type SandboxInputFileNameAllocation
} from '../../utils';
import { getSandboxUserId } from '../../utils/id';
import { createToolRunner, type SandboxToolCallValidator } from './type';
import type { ChatCompletionToolMessageContentPart } from '@fastgpt/global/core/ai/llm/type';
import { STOPPED_TOOL_RESPONSE_TEXT } from '../../../../../common/system/abort';

const ToolMap = {
  [SANDBOX_EDIT_FILE_TOOL_NAME]: createToolRunner(sandboxEditFileTool),
  [SANDBOX_FIND_TOOL_NAME]: createToolRunner(sandboxFindTool),
  [SANDBOX_GET_FILE_URL_TOOL_NAME]: createToolRunner(sandboxGetFileUrlTool),
  [SANDBOX_GREP_TOOL_NAME]: createToolRunner(sandboxGrepTool),
  [SANDBOX_LS_TOOL_NAME]: createToolRunner(sandboxLsTool),
  [SANDBOX_READ_FILE_TOOL_NAME]: createToolRunner(sandboxReadFileTool),
  [SANDBOX_SHELL_TOOL_NAME]: createToolRunner(sandboxShellTool),
  [SANDBOX_WRITE_FILE_TOOL_NAME]: createToolRunner(sandboxWriteFileTool)
};

export type SandboxToolCallResult = {
  success: boolean;
  input: Record<string, unknown>;
  response: string;
  durationSeconds: number;
  /** 工具主动返回的结构化 content（text / image_url parts）。 */
  content?: ChatCompletionToolMessageContentPart[];
};

/**
 * 执行一次 sandbox 工具调用。
 *
 * 这里负责解析 LLM 传入的 JSON 参数、按工具 schema 校验，并复用准备阶段创建的
 * SandboxClient。source/user/chat 上下文由 client 自身持有，单次工具调用不再重复传递。
 * 调用方可注入执行前校验，拒绝的调用直接返回错误，不接触沙箱。
 */
export const runSandboxTools = async ({
  toolName,
  args,
  sandboxClient,
  validate,
  signal
}: {
  toolName: string;
  args: string;
  sandboxClient: SandboxClient;
  validate?: SandboxToolCallValidator;
  signal?: AbortSignal;
}): Promise<SandboxToolCallResult> => {
  const startTime = Date.now();
  const getDuration = () => +((Date.now() - startTime) / 1000).toFixed(2);

  const validationError = validate?.({ toolName, args });
  if (validationError) {
    return {
      success: false,
      input: {},
      response: validationError,
      durationSeconds: getDuration()
    };
  }

  const tool = ToolMap[toolName as keyof typeof ToolMap];

  if (!tool) {
    return {
      success: false,
      input: {},
      response: `Unknown sandbox tool: ${toolName}`,
      durationSeconds: getDuration()
    };
  }

  if (signal?.aborted) {
    return {
      success: false,
      input: {},
      response: STOPPED_TOOL_RESPONSE_TEXT,
      durationSeconds: getDuration()
    };
  }

  const result = await (async () => {
    try {
      return await tool({
        sandboxInstance: sandboxClient,
        input: parseJsonArgs<Record<string, unknown>>(args),
        signal
      });
    } catch (error) {
      if (signal?.aborted) {
        return {
          success: false as const,
          error: STOPPED_TOOL_RESPONSE_TEXT
        };
      }
      throw error;
    }
  })();
  if (signal?.aborted) {
    return {
      success: false,
      input: result.success ? result.input : {},
      response: STOPPED_TOOL_RESPONSE_TEXT,
      durationSeconds: getDuration()
    };
  }
  if (!result.success) {
    return {
      success: false,
      input: {},
      response: result.error,
      durationSeconds: getDuration()
    };
  }

  return {
    success: true,
    input: result.input,
    response: result.response,
    durationSeconds: getDuration(),
    ...(result.content?.length ? { content: result.content } : {})
  };
};

/**
 * 准备 ToolCall 使用的运行态 sandbox。
 *
 * 该入口会获取当前会话 sandbox client，并把本轮用户输入文件写入 provider 文件系统。
 * 即使没有文件也会返回 sandbox client，供 sandbox entrypoint 和后续工具调用复用。
 */
export const prepareSandboxToolRuntime = async ({
  sourceType,
  sourceId,
  userId,
  chatId,
  files,
  allocation: providedAllocation,
  sandboxEntrypoint,
  sandboxEntrypointScope,
  readInputFile,
  onUpgrade,
  onUpgradeComplete
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  chatId: string;
  files: { path: string; url: string }[];
  allocation?: SandboxInputFileNameAllocation;
  sandboxEntrypoint?: string;
  sandboxEntrypointScope?: string;
  readInputFile?: SandboxInputFileReader;
  onUpgrade?: () => void;
  onUpgradeComplete?: () => void;
}) => {
  const {
    sandboxClient: instance,
    workspaceRoot,
    workDirectory
  } = await prepareAgentSandboxRuntime({
    sourceType,
    sourceId,
    userId,
    chatId,
    onUpgrade,
    onUpgradeComplete
  });
  const sandboxUserId = getSandboxUserId({ sourceType, userId });
  const allocation =
    providedAllocation ??
    getSandboxInputFileNameAllocation({
      scopeKey: buildSandboxInputFileScopeKey({
        sourceType,
        sourceId,
        userId: sandboxUserId,
        chatId
      }),
      sandbox: instance.opensandbox,
      workDirectory
    });
  const userInputItems = files.flatMap((file, index) => {
    const normalizedPath = file.path.replace(/^\.\//, '');
    return normalizedPath.startsWith(SANDBOX_USER_FILES_PATH)
      ? [{ file, index, url: file.url }]
      : [];
  });
  const allocatedByIndex = new Map(
    allocateSandboxInputFiles({
      items: userInputItems,
      getFilename: ({ file }) =>
        file.path.replace(/^\.\//, '').slice(SANDBOX_USER_FILES_PATH.length),
      allocation
    }).map(({ item, filename }) => [item.index, filename])
  );
  const writeEntries = files.map((file, index) => {
    const filename = allocatedByIndex.get(index);
    if (filename) {
      const relativePath = `${SANDBOX_USER_FILES_PATH}${filename}`;
      file.path = relativePath;
      return {
        ...file,
        path: instance.resolveRuntimePath(relativePath, { allowAbsolutePath: true })
      };
    }

    return {
      ...file,
      path: instance.resolveRuntimePath(file.path, { allowAbsolutePath: true })
    };
  });

  const steps: SandboxPrepareStep<SandboxPrepareContext>[] = [
    prepareWorkDirectory(),
    preparePackageMirrors(),
    ...(writeEntries.length > 0
      ? [
          async (ctx: SandboxPrepareContext) => {
            await writeUrlFilesToSandbox({
              sandbox: ctx.sandbox,
              files: writeEntries,
              readInputFile,
              ...(ctx.sandboxClient ? { eventContext: ctx.sandboxClient.getEventContext() } : {})
            });
            return ctx;
          }
        ]
      : []),
    ...(sandboxEntrypoint?.trim() && sandboxEntrypointScope
      ? [
          runSandboxEntrypoint({
            sandboxEntrypoint: sandboxEntrypoint.trim(),
            scope: sandboxEntrypointScope
          })
        ]
      : [])
  ];

  await prepareSandbox(
    {
      sandbox: instance.opensandbox,
      sandboxClient: instance,
      workDirectory,
      workspaceRoot
    },
    ...steps
  );
  return instance;
};

/**
 * 获取 sandbox 工具的展示信息。
 *
 * 仅返回全局工具表中已有工具的本地化名称和描述，供 workflow/tool UI 展示使用。
 */
export const getSandboxToolInfo = (name: string, lang: localeType = LangEnum.en) => {
  if (name in sandboxToolMap) {
    const info = sandboxToolMap[name];
    return {
      name: parseI18nString(info.name, lang),
      avatar: info.avatar,
      toolDescription: info.toolDescription
    };
  }
};
