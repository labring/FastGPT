import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import * as diskCheckModule from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import { invalidateIdeAgentPasswordCache } from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import * as volumeService from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { sandboxShellTool } from '@fastgpt/service/core/ai/sandbox/application/toolCall/shell.tool';

const markDockerRedZone = (claimName: string, limitBytes = 1024 * 1024 * 1024) =>
  redisCacheAdapter.set({
    key: asRedisLogicalKey(`agent-sandbox:docker-disk-exceeded:${claimName}`),
    value: JSON.stringify({ usedBytes: limitBytes + 1024, limitBytes }),
    ttlMs: 60_000
  });

const createSandboxInstance = (options: { withDiskProbe?: boolean; id?: string } = {}) => {
  const id = options.id ?? 'sbx-shell-1';
  const opensandbox = {
    id,
    sandboxId: `logical-${id}`,
    workspaceClaimName: `claim-${id}`,
    deleteFiles: vi.fn(async () => []),
    ...(options.withDiskProbe
      ? {
          getEndpoint: vi.fn(async () => ({
            url: '127.0.0.1:1319',
            protocol: 'http',
            headers: {}
          })),
          readFiles: vi.fn(async () => [{ content: Buffer.from('token'), error: null }])
        }
      : {})
  };
  return {
    ensureAvailable: vi.fn(async () => undefined),
    runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    exec: vi.fn(async () => ({ stdout: 'out', stderr: '', exitCode: 0, truncated: false })),
    getEventContext: vi.fn(() => ({
      sandboxId: opensandbox.sandboxId,
      instanceId: opensandbox.id,
      claimName: opensandbox.workspaceClaimName
    })),
    opensandbox
  } as any;
};

describe('sandboxShellTool', () => {
  const originalFetch = globalThis.fetch;
  let enqueueSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    invalidateIdeAgentPasswordCache();
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'kubernetes';
    enqueueSpy = vi
      .spyOn(diskCheckModule, 'enqueueSandboxDiskCheck')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    invalidateIdeAgentPasswordCache();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('rejects shell timeout out of bounds via schema validation', () => {
    expect(() => sandboxShellTool.zodSchema.parse({ command: 'sleep 1', timeout: 601 })).toThrow();
    expect(() => sandboxShellTool.zodSchema.parse({ command: 'sleep 1', timeout: 0 })).toThrow();
    expect(() => sandboxShellTool.zodSchema.parse({ command: 'sleep 1', timeout: -1 })).toThrow();
  });

  it('runs direct bash execution without tail/python3/prlimit on kubernetes runtime and forwards options', async () => {
    const sandbox = createSandboxInstance();

    const result = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'echo hi', timeout: 3 }
    });

    expect(result.response).toBe('out');
    expect(sandbox.exec).toHaveBeenLastCalledWith(`exec /bin/bash -c 'echo hi' 2>&1`, {
      timeout: 3
    });
    const [executedScript] = sandbox.exec.mock.calls[0]!;
    expect(executedScript).not.toContain('tail');
    expect(executedScript).not.toContain('python3');
    expect(executedScript).not.toContain('prlimit');
    expect(executedScript).not.toContain('| cat');
    expect(sandbox.opensandbox.deleteFiles).not.toHaveBeenCalled();

    const controller = new AbortController();
    await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'sleep 10', timeout: 30 },
      signal: controller.signal
    });
    expect(sandbox.exec).toHaveBeenLastCalledWith(`exec /bin/bash -c 'sleep 10' 2>&1`, {
      timeout: 30,
      signal: controller.signal
    });
  });

  it('skips pre-write statvfs under K8s dynamic PVC resize, ignores non-PVC disk errors when workspace is healthy, and expands without replaying when workspace is under pressure', async () => {
    const MIB = 1024 * 1024;
    const cfg = getTestInstanceConfig().subservice.agentSandbox;
    Object.assign(cfg.opensandbox, { runtime: 'kubernetes', enableDynamicPvcResize: true });
    cfg.common.storageSizeGi = 5;
    pvcResizeService.resetSandboxPvcResizeStateForTest();

    const fsRes = (usedMiB: number, availableMiB: number, totalMiB = 990) =>
      new Response(
        JSON.stringify({
          totalBytes: totalMiB * MIB,
          usedBytes: usedMiB * MIB,
          availableBytes: availableMiB * MIB
        }),
        { status: 200 }
      );
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    const claimName = 'fastgpt-session-shell-0';
    const resizeSpy = vi
      .spyOn(volumeService, 'resizeSessionVolume')
      .mockResolvedValue({ claimName, resized: true, capacityBytes: 2048 * MIB });

    const sandbox = createSandboxInstance({ withDiskProbe: true, id: 'sbx-k8s-dyn-shell' });
    sandbox.opensandbox.workspaceClaimName = claimName;

    // 1. 正常执行：写前 0 同步 statvfs RTT，不进入 runWithRecovery
    const okRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'echo k8s-dyn' }
    });
    expect(okRes.response).toBe('out');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sandbox.runWithRecovery).not.toHaveBeenCalled();

    // 2. `/tmp` 满盘但工作卷仍有充足空间：不 PATCH PVC，也不误报工作卷已扩容
    sandbox.exec.mockResolvedValueOnce({
      stdout: '',
      stderr: 'mktemp: failed in /tmp: No space left on device',
      exitCode: 1
    });
    fetchMock.mockResolvedValueOnce(fsRes(100, 840));
    const tmpRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'build-using-tmp' }
    });
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(tmpRes.response).not.toContain('automatically expanded');
    expect(tmpRes.response).toContain('Sandbox disk space is full');

    // 3. 工作卷达到水位：触发 +1Gi 在线扩容、绝不重放命令，并提示核查半成品
    vi.useFakeTimers();
    try {
      sandbox.exec.mockResolvedValueOnce({
        stdout: '',
        stderr: "dd: error writing 'big.bin': No space left on device",
        exitCode: 1
      });
      fetchMock.mockResolvedValueOnce(fsRes(900, 40)).mockResolvedValue(fsRes(900, 1050, 1998));
      const p = sandboxShellTool.execute({
        sandboxInstance: sandbox,
        params: { command: 'dd if=/dev/zero of=big.bin bs=1M count=2048' }
      });
      await vi.runAllTimersAsync();
      const enospcRes = await p;

      expect(resizeSpy).toHaveBeenCalledExactlyOnceWith(claimName, {
        storageSize: '2Gi',
        signal: expect.any(AbortSignal)
      });
      expect(sandbox.exec).toHaveBeenCalledTimes(3);
      expect(enospcRes.response).toContain('automatically expanded');
      expect(enospcRes.response).toContain('NOT automatically re-run');
    } finally {
      vi.useRealTimers();
      pvcResizeService.resetSandboxPvcResizeStateForTest();
    }
  });

  it('does not block foreground exit when background child inherits file-backed stdout/stderr and preserves truncation notices', async () => {
    const sandbox = createSandboxInstance();

    sandbox.exec.mockImplementationOnce(async (script: string) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'shell-tool-bg-'));
      const logFile = join(tempDir, 'execd.log');
      let fd: number | undefined = openSync(logFile, 'w');
      let bgPid: number | undefined;
      try {
        const startedAt = Date.now();
        const proc = spawnSync('/bin/bash', ['-c', script], {
          stdio: ['ignore', fd, fd],
          timeout: 5_000
        });
        const elapsedMs = Date.now() - startedAt;
        closeSync(fd);
        fd = undefined;
        const stdout = readFileSync(logFile, 'utf8');
        const pidMatch = stdout.match(/BG_PID=(\d+)/);
        bgPid = pidMatch ? Number(pidMatch[1]) : undefined;
        expect(elapsedMs).toBeLessThan(1_000);
        return {
          stdout,
          stderr: '',
          exitCode: proc.status ?? 1,
          truncated: false
        };
      } finally {
        if (bgPid !== undefined && Number.isFinite(bgPid)) {
          try {
            process.kill(bgPid, 'SIGKILL');
          } catch {}
        }
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {}
        }
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    const bgRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'sleep 5 & echo "BG_PID=$!"; echo ready' }
    });
    expect(bgRes.response).toContain('ready');

    const runReal = async (script: string) => {
      const proc = spawnSync('/bin/bash', ['-c', script], {
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 10_000
      });
      return {
        stdout: proc.stdout,
        stderr: proc.stderr,
        exitCode: proc.status ?? 1,
        truncated: false
      };
    };

    sandbox.exec.mockImplementationOnce(runReal);
    const smallRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'echo hello-small' }
    });
    expect(smallRes.response.trim()).toBe('hello-small');

    sandbox.exec.mockImplementationOnce(runReal);
    const largeRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'seq 1 2005' }
    });
    expect(largeRes.response).toContain('2005');
    expect(largeRes.response).not.toContain('\n1\n2\n');
    expect(largeRes.response).toContain(
      '[Showing last 2000 of 2005 lines. Redirect output to a file if you need full logs.]'
    );

    sandbox.exec.mockResolvedValueOnce({
      stdout: 'tail-bytes-only',
      stderr: '',
      exitCode: 5,
      truncated: true
    });
    const upstreamTruncatedRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'seq 1 30000; exit 5' }
    });
    expect(upstreamTruncatedRes.response).toContain('tail-bytes-only');
    expect(upstreamTruncatedRes.response).toContain('Command exited with code 5');
    expect(upstreamTruncatedRes.response).toMatch(
      /\[Showing last \d+ bytes of output\. Redirect output to a file if you need full logs\.\]/
    );
    expect(upstreamTruncatedRes.response).not.toMatch(/Showing last \d+ of \d+ lines/);
  });

  it('skips WAN probe and runWithRecovery in green docker mode, applying static storageSizeGi prlimit directly', async () => {
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 4;
    const expectedLimit = 4 * 1024 * 1024 * 1024;
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;

    const sandbox = createSandboxInstance({ id: 'sbx-docker-green' });
    await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'echo hi' }
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sandbox.runWithRecovery).not.toHaveBeenCalled();
    const [executedScript] = sandbox.exec.mock.calls[0]!;
    expect(executedScript).toBe(
      `prlimit --fsize=${expectedLimit}:${expectedLimit} -- /bin/bash -c 'echo hi' 2>&1; exit $?`
    );
  });

  it('degrades to prlimit --fsize=0:0 purely from Redis cache, preserves stdout/exit via PIPESTATUS, enqueues check, and restores once Redis clears', async () => {
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 1;
    const limit = 1024 * 1024 * 1024;
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;

    const sandbox = createSandboxInstance({ id: 'sbx-docker-exceeded' });
    const claimName = sandbox.opensandbox.workspaceClaimName;
    const redKey = asRedisLogicalKey(`agent-sandbox:docker-disk-exceeded:${claimName}`);
    try {
      await markDockerRedZone(claimName, limit);
      sandbox.exec.mockImplementationOnce(async (script: string) => {
        expect(script).toBe(
          `prlimit --fsize=0:0 -- /bin/bash -c 'echo ready; exit 7' 2>&1 | cat; exit "\${PIPESTATUS[0]}"`
        );
        expect(script).not.toContain('tail');
        expect(script).not.toContain('mkfifo');
        expect(script).not.toContain('python3');
        // 在无 Linux prlimit 的宿主（如 macOS）剥离 prlimit 前缀，真实验证管道 + PIPESTATUS[0] 透传 stdout 与退出码。
        const runnableScript = script.replaceAll(/prlimit --fsize=\d+:\d+ -- /g, '');
        const proc = spawnSync('/bin/bash', ['-c', runnableScript], {
          encoding: 'utf8',
          timeout: 5_000
        });
        return {
          stdout: proc.stdout,
          stderr: proc.stderr,
          exitCode: proc.status ?? 1,
          truncated: false
        };
      });

      const result = await sandboxShellTool.execute({
        sandboxInstance: sandbox,
        params: { command: 'echo ready; exit 7' }
      });

      expect(result.response).toContain('ready');
      expect(result.response).toContain('Command exited with code 7');
      expect(result.response).toContain('RLIMIT_FSIZE=0');
      expect(result.response).toContain('/home/sandbox');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sandbox.runWithRecovery).not.toHaveBeenCalled();
      expect(enqueueSpy).toHaveBeenCalledWith(sandbox.opensandbox);

      // 后台 10s 延迟 MQ 检查清理 Redis 键后，前台直接恢复正常单文件配额且全程 0 WAN RTT。
      await redisCacheAdapter.delete(redKey);
      await sandboxShellTool.execute({
        sandboxInstance: sandbox,
        params: { command: 'echo ok' }
      });
      const [secondScript] = sandbox.exec.mock.calls[1]!;
      expect(secondScript).toBe(
        `prlimit --fsize=${limit}:${limit} -- /bin/bash -c 'echo ok' 2>&1; exit $?`
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await redisCacheAdapter.delete(redKey);
    }
  });

  it('appends cleanup guidance on ENOSPC or Docker SIGXFSZ non-zero exit and avoids false positives on exit 0', async () => {
    const sandbox = createSandboxInstance();

    sandbox.exec.mockResolvedValueOnce({
      stdout: '',
      stderr: "dd: error writing 'big.bin': No space left on device",
      exitCode: 1,
      truncated: false
    });
    const fullRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'dd if=/dev/zero of=big.bin bs=1M count=2048' }
    });
    expect(fullRes.response).toContain('No space left on device');
    expect(fullRes.response).toContain('Command exited with code 1');
    expect(fullRes.response).toContain('Sandbox disk space is full');
    expect(fullRes.response).not.toContain('RLIMIT_FSIZE=0');

    sandbox.exec.mockResolvedValueOnce({
      stdout: 'app.log:12: No space left on device',
      stderr: '',
      exitCode: 0,
      truncated: false
    });
    const grepRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'grep "No space left on device" app.log' }
    });
    expect(grepRes.response).not.toContain('Sandbox disk space is full');

    // Docker 绿区下运行期单文件触发 SIGXFSZ：返回 153 提示。
    getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = 'docker';
    const dockerSandbox = createSandboxInstance({ id: 'sbx-docker-sigxfsz' });
    dockerSandbox.exec.mockImplementationOnce(async (script: string) => {
      const runnableScript = script.replaceAll(/prlimit --fsize=\d+:\d+ -- /g, '');
      const proc = spawnSync('/bin/bash', ['-c', runnableScript], {
        encoding: 'utf8',
        timeout: 5_000
      });
      expect(proc.signal).toBeNull();
      return {
        stdout: proc.stdout,
        stderr: proc.stderr,
        exitCode: proc.status ?? -1,
        truncated: false
      };
    });
    const sigxfszRes = await sandboxShellTool.execute({
      sandboxInstance: dockerSandbox,
      params: { command: 'kill -XFSZ $$' }
    });
    expect(sigxfszRes.response).toContain('Command exited with code 153');
    expect(sigxfszRes.response).toContain('Sandbox single-file write limit exceeded (1.00 GiB)');
  });

  it('returns combined output and a non-zero exit status as plain text', async () => {
    const sandbox = createSandboxInstance();
    sandbox.exec.mockResolvedValueOnce({ stdout: 'out', stderr: 'err', exitCode: 2 });

    const result = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'bad-command' }
    });

    expect(result.response).toBe('out\nerr\n\nCommand exited with code 2');
  });

  it('surfaces null exitCode failures and timeout diagnostics instead of hiding them as exit 0', async () => {
    const sandbox = createSandboxInstance();
    sandbox.exec.mockResolvedValueOnce({
      stdout: '',
      stderr: 'CommandExecError: fork/exec /bin/bash: no such file or directory',
      exitCode: null
    });

    const nullExitRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'broken-exec' }
    });
    expect(nullExitRes.response).toBe(
      'CommandExecError: fork/exec /bin/bash: no such file or directory\n\nCommand failed without an exit code'
    );

    sandbox.exec.mockResolvedValueOnce({
      stdout: 'partial output',
      stderr: 'CommandTimeout: command timed out after 5s: signal: killed',
      exitCode: -1
    });
    const timeoutRes = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'sleep 30', timeout: 5 }
    });
    expect(timeoutRes.response).toBe(
      'partial output\nCommandTimeout: command timed out after 5s: signal: killed\n\nCommand exited with code -1'
    );
  });

  it('keeps the tail of long output and suggests redirecting to a file', async () => {
    const sandbox = createSandboxInstance();
    sandbox.exec.mockResolvedValueOnce({
      stdout: Array.from({ length: 2001 }, (_, index) => `line ${index + 1}`).join('\n'),
      stderr: '',
      exitCode: 0
    });

    const result = await sandboxShellTool.execute({
      sandboxInstance: sandbox,
      params: { command: 'generate-output' }
    });

    expect(result.response).toContain('line 2\nline 3');
    expect(result.response).not.toContain('line 1\nline 2');
    expect(result.response).toMatch(
      /\[Showing last 2000 of 2001 lines\. Redirect output to a file if you need full logs\.\]/
    );
    expect(sandbox.opensandbox.deleteFiles).not.toHaveBeenCalled();
  });
});
