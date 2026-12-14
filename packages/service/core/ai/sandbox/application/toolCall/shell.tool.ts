/**
 * 沙盒业务层：定义 sandbox shell 执行工具。
 *
 * 只描述工具参数和执行逻辑，运行态准备由 toolCall 编排层负责。
 */
import z from 'zod';
import { defineTool } from './type';
import { shellQuote } from '@fastgpt/global/common/string/utils';
import {
  checkDockerSandboxDiskQuota,
  formatAgentDiskExpandedNotice,
  formatAgentDiskQuotaNotice
} from '../quota';
import { enqueueSandboxDiskCheck } from '../diskCheck';
import { expandSandboxPvcOnDiskFull } from '../pvcResize/service';
import { getSandboxCommandDiskFullReason } from '../../infrastructure/opensandbox/errors';
import { recordSandboxDiskQuotaEvent } from '../../observability/events';
import { truncateSandboxToolOutput } from './utils';

const SandboxShellToolSchema = z.object({
  command: z.string(),
  timeout: z.number().int().min(1).max(600).optional()
});

export const sandboxShellTool = defineTool({
  zodSchema: SandboxShellToolSchema,
  skipEnsureAvailable: true,
  execute: async ({ sandboxInstance, params, signal }) => {
    // 1. Docker 仅读 1 次 Redis 超限缓存（0 WAN RTT、不进 runWithRecovery）；K8s 写前零探盘。
    const quotaStatus = await checkDockerSandboxDiskQuota(sandboxInstance.opensandbox);
    const fsizeLimit = (() => {
      if (!quotaStatus.enabled) return undefined;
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
    enqueueSandboxDiskCheck(sandboxInstance.opensandbox);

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
    const quotaNotice = await (async () => {
      if (quotaStatus.exceeded) {
        recordSandboxDiskQuotaEvent({
          ...sandboxInstance.getEventContext(),
          usedBytes: quotaStatus.usedBytes,
          limitBytes: quotaStatus.limitBytes
        });
        return formatAgentDiskQuotaNotice(quotaStatus, 'shell');
      }
      const diskFullReason = getSandboxCommandDiskFullReason({
        exitCode: result.exitCode,
        output: rawOutput
      });
      if (!diskFullReason) return '';
      if (diskFullReason === 'fileSizeLimit') {
        recordSandboxDiskQuotaEvent({
          ...sandboxInstance.getEventContext(),
          message: 'Sandbox single-file write limit exceeded (SIGXFSZ)'
        });
        return formatAgentDiskQuotaNotice(quotaStatus, 'fileSizeLimit');
      }
      if (
        !quotaStatus.enabled &&
        // 命令输出无法区分 `/tmp` 等临时层与 `$HOME` 工作卷：先按工作卷水位探针确认压力再决定是否 PATCH。
        (await expandSandboxPvcOnDiskFull({
          sandbox: sandboxInstance.opensandbox,
          strategy: 'threshold',
          signal
        }))
      ) {
        return formatAgentDiskExpandedNotice();
      }
      recordSandboxDiskQuotaEvent({
        ...sandboxInstance.getEventContext(),
        message: 'Sandbox disk space is full during shell execution'
      });
      return formatAgentDiskQuotaNotice(undefined, 'shell');
    })();

    return {
      response: [output.content, truncationNotice, exitNotice, quotaNotice]
        .filter(Boolean)
        .join('\n\n')
    };
  }
});
