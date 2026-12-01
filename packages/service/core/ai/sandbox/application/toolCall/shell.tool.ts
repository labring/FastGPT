/**
 * 沙盒业务层：定义 sandbox shell 执行工具。
 *
 * 只描述工具参数和执行逻辑，运行态准备由 toolCall 编排层负责。
 */
import z from 'zod';
import { defineTool } from './type';
import { shellQuote } from '@fastgpt/global/common/string/utils';
import {
  formatAgentDiskQuotaNotice,
  hasSandboxPreWriteDiskCheck,
  prepareSandboxDiskForWrite,
  type SandboxDiskQuotaStatus
} from '../quota';
import { getSandboxCommandDiskFullReason } from '../../infrastructure/opensandbox/errors';
import { truncateSandboxToolOutput } from './utils';

const SandboxShellToolSchema = z.object({
  command: z.string(),
  timeout: z.number().int().min(1).max(600).optional()
});

export const sandboxShellTool = defineTool({
  zodSchema: SandboxShellToolSchema,
  skipEnsureAvailable: true,
  execute: async ({ sandboxInstance, params, signal }) => {
    // 1. 仅在当前运行时启用写前磁盘检查（Docker 软限制或 K8s 动态 PVC 扩容）时进入自愈上下文准备磁盘；
    //    非可恢复/不可用错误捕获后继续交由 sandboxInstance.exec() 统一降级返回 ExecuteResult。
    let quotaStatus: SandboxDiskQuotaStatus | undefined;
    if (hasSandboxPreWriteDiskCheck()) {
      try {
        quotaStatus = await sandboxInstance.runWithRecovery(
          () =>
            prepareSandboxDiskForWrite(sandboxInstance.opensandbox, {
              rethrowRecoverable: true,
              signal
            }),
          signal ? { signal } : undefined
        );
      } catch {
        quotaStatus = undefined;
      }
    }
    const fsizeLimit = (() => {
      if (!quotaStatus?.enabled) return undefined;
      return quotaStatus.exceeded ? 0 : quotaStatus.limitBytes;
    })();

    const quotedCommand = shellQuote(params.command);
    const execCommand = (() => {
      if (fsizeLimit === undefined) {
        return `exec /bin/bash -c ${quotedCommand} 2>&1`;
      }
      if (fsizeLimit > 0) {
        // 不使用 exec，避免单命令直接被 SIGXFSZ 杀死时 execd 将信号退出报成 -1 而丢失 153。
        return `prlimit --fsize=${fsizeLimit}:${fsizeLimit} -- /bin/bash -c ${quotedCommand} 2>&1; exit $?`;
      }
      // RLIMIT_FSIZE=0 时直接写 execd 落盘日志会触发 SIGXFSZ (153)，需通过匿名管道转交 cat 写出并保留原退出码。
      return `prlimit --fsize=0:0 -- /bin/bash -c ${quotedCommand} 2>&1 | cat; exit "\${PIPESTATUS[0]}"`;
    })();

    const execOptions =
      params.timeout !== undefined || signal !== undefined
        ? {
            ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
            ...(signal !== undefined ? { signal } : {})
          }
        : undefined;
    const result = execOptions
      ? await sandboxInstance.exec(execCommand, execOptions)
      : await sandboxInstance.exec(execCommand);

    const rawOutput = [result.stdout, result.stderr].filter(Boolean).join('\n');
    const output = truncateSandboxToolOutput({ content: rawOutput, direction: 'tail' });
    const truncationNotice = (() => {
      if (!output.truncated && !result.truncated) return '';
      const hint = 'Redirect output to a file if you need full logs.';
      if (!result.truncated && output.truncatedBy === 'lines') {
        return `[Showing last ${output.outputLines} of ${output.totalLines} lines. ${hint}]`;
      }
      return `[Showing last ${output.outputBytes} bytes of output. ${hint}]`;
    })();
    const exitNotice = (() => {
      if (result.exitCode === 0) return '';
      if (result.exitCode === null) return 'Command failed without an exit code';
      return `Command exited with code ${result.exitCode}`;
    })();
    const quotaNotice = (() => {
      if (quotaStatus?.exceeded) {
        return formatAgentDiskQuotaNotice(quotaStatus, 'shell');
      }
      const diskFullReason = getSandboxCommandDiskFullReason({
        exitCode: result.exitCode,
        output: rawOutput
      });
      if (diskFullReason === 'fileSizeLimit') {
        return formatAgentDiskQuotaNotice(quotaStatus, 'fileSizeLimit');
      }
      if (diskFullReason === 'diskFull') {
        return formatAgentDiskQuotaNotice(undefined, 'shell');
      }
      return '';
    })();

    return {
      response: [output.content, truncationNotice, exitNotice, quotaNotice]
        .filter(Boolean)
        .join('\n\n')
    };
  }
});
