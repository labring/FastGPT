import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  getSystemInstanceConfig,
  publishSystemInstanceConfigSnapshot
} from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import {
  CommandExecutionError,
  ConnectionError,
  isRecoverableSandboxError,
  SandboxNotFoundError,
  SandboxOutcomeUnknownError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  stop: vi.fn(),
  delete: vi.fn(),
  disconnectSandbox: vi.fn(),
  log: { error: vi.fn(), warn: vi.fn() }
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/service', () => ({
  ensureSandboxRuntime: mocks.ensure
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', () => ({
  stopSandboxResource: mocks.stop,
  deleteSandboxResource: mocks.delete
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  disconnectSandbox: mocks.disconnectSandbox
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile', () => ({
  getSandboxStaticRuntimePaths: () => ({
    workDirectory: '/workspace',
    homeDirectory: '/home/sandbox',
    skillsRootPath: '/workspace/skills',
    builtinSkillsRootPath: '/var/lib/fastgpt-runtime/skills'
  })
}));
vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => mocks.log,
  LogCategories: { MODULE: { AI: { SANDBOX: 'sandbox' } } }
}));

const query = {
  sandboxId: 'sandbox',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app',
  userId: 'user',
  chatId: 'chat'
};

const makeRuntime = () => ({
  resource: { ...query, provider: 'opensandbox', status: 'running', teamId: 'team' },
  opensandbox: {
    id: 'remote-1',
    close: vi.fn(async () => undefined),
    createDirectories: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }))
  }
});

const makeCmdErr = (cmd: string, started = false) =>
  new CommandExecutionError(`Command execution failed: ${cmd}`, {
    command: cmd,
    started,
    cause: started
      ? new TypeError('fetch failed')
      : new ConnectionError('5s', { cause: new DOMException('t', 'TimeoutError') })
  });
const makeUnknown = (cmd: string, started = false) =>
  new SandboxOutcomeUnknownError('unknown', { cause: makeCmdErr(cmd, started) });

let runtime: ReturnType<typeof makeRuntime>;

beforeEach(() => {
  vi.clearAllMocks();
  runtime = makeRuntime();
  mocks.ensure.mockResolvedValue(runtime);
  mocks.stop.mockResolvedValue(undefined);
  mocks.delete.mockResolvedValue(undefined);
  mocks.disconnectSandbox.mockResolvedValue(undefined);
});

describe('SandboxClient', () => {
  it.each([ChatSourceTypeEnum.app, ChatSourceTypeEnum.workflowBuilder])(
    'coalesces concurrent preparation and prepares the %s chat directory once',
    async (sourceType) => {
      const client = await getSandboxClient({ ...query, sourceType });
      let resolve!: (value: typeof runtime) => void;
      mocks.ensure.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        })
      );
      const first = client.exec('first');
      const second = client.exec('second');
      expect(mocks.ensure).toHaveBeenCalledTimes(2);
      resolve(runtime);
      await Promise.all([first, second]);
      expect(runtime.opensandbox.createDirectories).toHaveBeenCalledTimes(1);
      expect(runtime.opensandbox.execute).toHaveBeenCalledTimes(2);
      expect(runtime.opensandbox.execute).toHaveBeenCalledWith(
        'first',
        expect.objectContaining({ workingDirectory: client.getRuntimePaths().sessionWorkDirectory })
      );
    }
  );

  it('disconnects old handle and re-prepares chat directory when opensandbox handle changes', async () => {
    const client = await getSandboxClient(query);
    await client.exec('first');
    const next = makeRuntime();
    mocks.ensure.mockResolvedValue(next);

    await client.exec('second', { timeout: 3 });

    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(runtime.opensandbox);
    expect(next.opensandbox.execute).toHaveBeenCalledWith('second', {
      timeoutMs: 3000,
      workingDirectory: client.getRuntimePaths().sessionWorkDirectory
    });
    expect(next.opensandbox.createDirectories).toHaveBeenCalledTimes(1);
    expect(client.resolveRuntimePath('file.txt')).toBe('/workspace/sessions/chat/file.txt');
  });

  it('recovers and retries once on confirmed container unavailable errors during exec with full timeout', async () => {
    const client = await getSandboxClient(query);
    const recovered = makeRuntime();
    mocks.ensure.mockResolvedValueOnce(runtime).mockResolvedValueOnce(recovered);
    runtime.opensandbox.execute.mockRejectedValueOnce(new SandboxNotFoundError('gone'));

    const res = await client.exec('retry-me', { timeout: 20 });

    expect(res).toMatchObject({ exitCode: 0, stdout: 'ok' });
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(runtime.opensandbox);
    expect(mocks.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ verifyHealth: true }));
    expect(recovered.opensandbox.createDirectories).toHaveBeenCalledTimes(1);
    expect(recovered.opensandbox.execute).toHaveBeenCalledExactlyOnceWith('retry-me', {
      timeoutMs: 20_000,
      workingDirectory: client.getRuntimePaths().sessionWorkDirectory
    });
  });

  it('heals without replaying SandboxOutcomeUnknownError (attempt 0 & 1), forwards idempotent, sanitizes logs, and recovers prepareWorkDirectory', async () => {
    const setupPair = async () => {
      const client = await getSandboxClient(query);
      const recovered = makeRuntime();
      mocks.ensure.mockResolvedValueOnce(runtime).mockResolvedValueOnce(recovered);
      return { client, recovered };
    };
    const warnMsg = 'Sandbox runtime failed';
    for (const [cmd, started, stage, reason] of [
      ['echo side-effect >> log.txt', false, 'pre_init', '5s'],
      ['rm -rf secret-dir', true, 'post_init', 'fetch failed']
    ] as const) {
      mocks.log.warn.mockClear();
      mocks.disconnectSandbox.mockClear();
      const { client, recovered } = await setupPair();
      runtime.opensandbox.execute.mockRejectedValueOnce(makeUnknown(cmd, started));
      const res = await client.exec(cmd, { timeout: 20 });
      expect(res).toMatchObject({ exitCode: -1, stderr: expect.stringContaining(`(${reason})`) });
      expect(res.stderr).not.toContain(cmd);
      expect(mocks.log.warn).toHaveBeenCalledWith(
        warnMsg,
        expect.objectContaining({
          operation: 'runtime',
          sandboxId: query.sandboxId,
          code: 'OUTCOME_UNKNOWN',
          stage,
          error: expect.stringContaining(reason)
        })
      );
      expect(mocks.log.warn.mock.calls[0]?.[1]).not.toHaveProperty('reason');
      expect(JSON.stringify(mocks.log.warn.mock.calls)).not.toContain(cmd);
      expect(mocks.disconnectSandbox.mock.calls.length > 0).toBe(!started);
      expect(recovered.opensandbox.execute).not.toHaveBeenCalled();
    }

    const p2 = await setupPair();
    mocks.log.warn.mockClear();
    runtime.opensandbox.execute.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
    p2.recovered.opensandbox.execute.mockRejectedValueOnce(makeUnknown('echo secret'));
    expect((await p2.client.exec('echo secret')).stderr).not.toContain('echo secret');
    expect(p2.recovered.opensandbox.execute).toHaveBeenCalledTimes(1);
    // 容器 A 触发自愈重建到容器 B 后重试失败，归属须更新为新容器 B
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Sandbox runtime failed',
      expect.objectContaining({ instanceId: p2.recovered.opensandbox.id })
    );

    const pUnknown = await setupPair();
    mocks.log.warn.mockClear();
    runtime.opensandbox.execute.mockRejectedValueOnce(makeUnknown('non-idempotent-cmd'));
    expect((await pUnknown.client.exec('non-idempotent-cmd')).stderr).toContain(
      'outcome is unknown'
    );
    // 结果未知仅修复连接不重放时，归属须保留原执行容器 A 而非重建后的新容器 B
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Sandbox runtime failed',
      expect.objectContaining({ instanceId: runtime.opensandbox.id })
    );

    const idem = await setupPair();
    runtime.opensandbox.execute.mockRejectedValueOnce(makeCmdErr('rg --files'));
    expect(await idem.client.exec('rg --files', { timeout: 20, idempotent: true })).toMatchObject({
      exitCode: 0
    });
    expect(idem.recovered.opensandbox.execute).toHaveBeenCalledExactlyOnceWith('rg --files', {
      timeoutMs: 20_000,
      idempotent: true,
      workingDirectory: idem.client.getRuntimePaths().sessionWorkDirectory
    });

    const dir = await setupPair();
    runtime.opensandbox.createDirectories.mockRejectedValueOnce(
      new Error('Redirect chain timed out (overallTimeoutMs=30000)')
    );
    expect(await dir.client.exec('echo ok')).toMatchObject({ exitCode: 0 });
    expect(dir.recovered.opensandbox.execute).toHaveBeenCalledTimes(1);

    const failRec = await getSandboxClient(query);
    mocks.ensure.mockResolvedValueOnce(runtime).mockRejectedValueOnce(new Error('down'));
    runtime.opensandbox.execute.mockRejectedValueOnce(makeUnknown('migrate'));
    expect((await failRec.exec('migrate')).stderr).toContain('outcome is unknown');
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Failed to recover sandbox after uncertain transient error',
      expect.objectContaining({ sandboxId: query.sandboxId })
    );

    const defer = Promise.withResolvers<typeof runtime>();
    mocks.ensure
      .mockResolvedValueOnce(runtime)
      .mockResolvedValueOnce(runtime)
      .mockReturnValueOnce(defer.promise);
    const abortClient = await getSandboxClient(query);
    runtime.opensandbox.execute.mockRejectedValueOnce(makeUnknown('sleep 5'));
    const ctrl = new AbortController();
    const abortExec = abortClient.exec('sleep 5', { signal: ctrl.signal });
    await vi.waitFor(() =>
      expect(mocks.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ verifyHealth: true }))
    );
    ctrl.abort();
    defer.reject(new Error('late'));
    expect(await abortExec).toMatchObject({ stderr: 'Command execution aborted' });

    mocks.disconnectSandbox.mockClear();
    mocks.log.error.mockClear();
    mocks.ensure.mockResolvedValue(runtime);
    const startedClient = await getSandboxClient(query);
    runtime.opensandbox.execute.mockRejectedValueOnce(makeCmdErr('rm -rf build', true));
    expect(await startedClient.exec('rm -rf build')).toMatchObject({
      exitCode: -1,
      stderr: 'Failed to execute sandbox: fetch failed'
    });
    expect(mocks.log.error).toHaveBeenCalledWith(
      'Sandbox runtime failed',
      expect.objectContaining({
        operation: 'runtime',
        sandboxId: query.sandboxId,
        code: 'COMMAND_FAILED',
        stage: 'post_init',
        error: 'fetch failed'
      })
    );
    expect(mocks.log.error.mock.calls[0]?.[1]).not.toHaveProperty('reason');
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain('rm -rf build');
    expect(mocks.disconnectSandbox).not.toHaveBeenCalled();

    // OpenSandbox 1.3.0 HTTP 401 error.message 含 Bearer 与配置密钥：普通失败与结果未知双路径均脱敏日志全载荷与 stderr
    const prevSnapshot = getSystemInstanceConfig();
    const secret = 'cfg-opensandbox-key-999';
    publishSystemInstanceConfigSnapshot({
      snapshot: resolveSystemInstanceConfig({
        subservice: { agentSandbox: { opensandbox: { apiKey: secret } } }
      })
    });
    try {
      const makeAuthCmdErr = (started: boolean) =>
        new CommandExecutionError('Command execution failed: echo hi', {
          command: 'echo hi',
          started,
          cause: new SandboxApiException({
            message: 'Run command failed',
            statusCode: 401,
            rawBody: JSON.stringify({
              error: { message: `Auth rejected Bearer tok-secret-401 key=${secret}` }
            }),
            error: { code: 'UNEXPECTED_RESPONSE', message: 'Run command failed' }
          })
        });
      const authCases = [
        [makeAuthCmdErr(false), mocks.log.error, 'pre_init'],
        [
          new SandboxOutcomeUnknownError('unknown', { cause: makeAuthCmdErr(true) }),
          mocks.log.warn,
          'post_init'
        ]
      ] as const;
      for (const [errObj, logSpy, expectStage] of authCases) {
        logSpy.mockClear();
        runtime.opensandbox.execute.mockRejectedValueOnce(errObj);
        const res = await startedClient.exec('echo hi');
        expect(res.stderr).toContain('[401 UNEXPECTED_RESPONSE]');
        expect(res.stderr).toContain('Bearer ***');
        expect(res.stderr).not.toMatch(/tok-secret-401|cfg-opensandbox-key-999/);
        const payload = logSpy.mock.calls[0]?.[1];
        expect(payload).toMatchObject({
          stage: expectStage,
          error: expect.stringContaining('[401 UNEXPECTED_RESPONSE]')
        });
        expect(payload).not.toHaveProperty('reason');
        const logText = JSON.stringify(logSpy.mock.calls);
        expect(logText).toContain('Bearer ***');
        expect(logText).not.toMatch(/tok-secret-401|cfg-opensandbox-key-999/);
      }
    } finally {
      publishSystemInstanceConfigSnapshot({ snapshot: prevSnapshot });
    }

    mocks.log.error.mockClear();
    mocks.ensure.mockRejectedValueOnce(new UserError(SandboxErrEnum.agentSandboxInitializing));
    const userErrRes = await startedClient.exec('echo blocked');
    expect(userErrRes.exitCode).toBe(-1);
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  it('retries failed directory creation on the next command', async () => {
    const client = await getSandboxClient(query);
    runtime.opensandbox.createDirectories.mockRejectedValueOnce(new Error('mkdir failed'));
    expect(await client.exec('first')).toMatchObject({ exitCode: -1 });
    expect(await client.exec('second')).toMatchObject({ exitCode: 0 });
    expect(runtime.opensandbox.createDirectories).toHaveBeenCalledTimes(2);
  });

  it('returns command failures in tool output and preserves identity context', async () => {
    const client = await getSandboxClient(query);
    runtime.opensandbox.execute.mockRejectedValueOnce(new Error('transport failed'));
    expect(await client.exec('first')).toMatchObject({
      exitCode: -1,
      stderr: expect.stringContaining('transport failed')
    });
    expect(client.getSandboxId()).toBe(query.sandboxId);
    expect(client.getContext()).toMatchObject({ sourceId: query.sourceId, chatId: query.chatId });
  });

  it('does not create chat directories for Skill Edit', async () => {
    const client = await getSandboxClient({ ...query, sourceType: ChatSourceTypeEnum.skillEdit });
    await client.exec('echo skill');
    expect(runtime.opensandbox.createDirectories).not.toHaveBeenCalled();
    expect(runtime.opensandbox.execute).toHaveBeenCalledWith('echo skill', {
      timeoutMs: undefined
    });
  });
  it('skips opensandbox.execute when signal aborts while prepareWorkDirectory is pending', async () => {
    const client = await getSandboxClient(query);
    const dirDeferred = Promise.withResolvers<undefined>();
    runtime.opensandbox.createDirectories.mockReturnValueOnce(dirDeferred.promise);
    const controller = new AbortController();

    const execPromise = client.exec('echo late', { signal: controller.signal });
    await vi.waitFor(() => expect(runtime.opensandbox.createDirectories).toHaveBeenCalledTimes(1));
    controller.abort();
    dirDeferred.resolve(undefined);

    await expect(execPromise).resolves.toEqual({
      stdout: '',
      stderr: 'Command execution aborted',
      exitCode: -1
    });
    expect(runtime.opensandbox.execute).not.toHaveBeenCalled();
  });

  it.each(['stop', 'delete'] as const)('closes the connection before %s', async (action) => {
    const client = await getSandboxClient(query);
    await client[action]();
    const operation = action === 'stop' ? mocks.stop : mocks.delete;
    expect(operation).toHaveBeenCalledWith({
      sandboxId: query.sandboxId
    });
    expect(mocks.disconnectSandbox.mock.invocationCallOrder[0]).toBeLessThan(
      operation.mock.invocationCallOrder[0]
    );
  });

  it('recovers wrapped SandboxNotFoundError / 404 container errors in runWithRecovery but not FILE_NOT_FOUND', async () => {
    const client = await getSandboxClient(query);
    const recovered = makeRuntime();
    mocks.ensure.mockResolvedValueOnce(runtime).mockResolvedValueOnce(recovered);

    const retried = await client.runWithRecovery(async () => {
      if (Object.is(client.opensandbox, runtime.opensandbox)) {
        throw new Error('Workflow Builder document is missing', {
          cause: new SandboxNotFoundError('gone')
        });
      }
      return 'ok';
    });
    expect(retried).toBe('ok');
    expect(mocks.ensure).toHaveBeenCalledTimes(3);
    expect(mocks.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ verifyHealth: true }));

    vi.clearAllMocks();
    mocks.ensure.mockResolvedValue(runtime);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    const container404Client = await getSandboxClient(query);
    const recovered2 = makeRuntime();
    mocks.ensure.mockResolvedValueOnce(runtime).mockResolvedValueOnce(recovered2);
    const container404Retried = await container404Client.runWithRecovery(async () => {
      if (Object.is(container404Client.opensandbox, runtime.opensandbox)) {
        throw new SandboxApiException({
          message: 'sandbox missing',
          statusCode: 404,
          rawBody: '{"code":"SANDBOX_NOT_FOUND"}'
        });
      }
      return 'recovered-404';
    });
    expect(container404Retried).toBe('recovered-404');
    expect(mocks.ensure).toHaveBeenCalledTimes(3);
    expect(mocks.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ verifyHealth: true }));

    vi.clearAllMocks();
    mocks.ensure.mockResolvedValue(runtime);
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    const fileMissingClient = await getSandboxClient(query);
    await expect(
      fileMissingClient.runWithRecovery(async () => {
        throw new Error('Workflow Builder document is missing', {
          cause: new SandboxApiException({
            message: 'file missing',
            statusCode: 404,
            error: { code: 'FILE_NOT_FOUND', message: 'file missing' }
          })
        });
      })
    ).rejects.toThrow('Workflow Builder document is missing');
    expect(mocks.ensure).toHaveBeenCalledTimes(2);
    expect(mocks.ensure).not.toHaveBeenCalledWith(expect.objectContaining({ verifyHealth: true }));
    expect(mocks.disconnectSandbox).not.toHaveBeenCalled();
  });

  it('forwards AbortSignal in exec, skips recovery when aborted, and short-circuits pre-aborted signals', async () => {
    const client = await getSandboxClient(query);
    const ensureCallsBeforeAbort = mocks.ensure.mock.calls.length;

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client.exec('echo never', { timeout: 5, signal: preAborted.signal })
    ).resolves.toEqual({
      stdout: '',
      stderr: 'Command execution aborted',
      exitCode: -1
    });
    expect(mocks.ensure).toHaveBeenCalledTimes(ensureCallsBeforeAbort);
    expect(runtime.opensandbox.execute).not.toHaveBeenCalled();
    await expect(
      client.runWithRecovery(async () => 'never', { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const activeController = new AbortController();
    runtime.opensandbox.execute.mockImplementationOnce(async () => {
      activeController.abort(new Error('user paused'));
      throw new SandboxNotFoundError('gone after abort');
    });

    await expect(
      client.exec('sleep 10', { timeout: 30, signal: activeController.signal })
    ).resolves.toEqual({
      stdout: '',
      stderr: 'Command execution aborted',
      exitCode: -1
    });
    expect(runtime.opensandbox.execute).toHaveBeenCalledWith('sleep 10', {
      timeoutMs: 30_000,
      signal: activeController.signal,
      workingDirectory: client.getRuntimePaths().sessionWorkDirectory
    });
    expect(mocks.disconnectSandbox).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalledWith(expect.objectContaining({ verifyHealth: true }));
  });
});

describe('isRecoverableSandboxError', () => {
  it('handles cyclic and overly deep cause chains without overflowing while excluding FILE_NOT_FOUND', () => {
    const errA = new Error('cycle A') as Error & { cause?: unknown };
    const errB = new Error('cycle B', { cause: errA });
    errA.cause = errB;
    expect(isRecoverableSandboxError(errA)).toBe(false);

    let withinDepth: Error = new SandboxNotFoundError('gone');
    for (let i = 0; i < 7; i++) {
      withinDepth = new Error(`wrap-${i}`, { cause: withinDepth });
    }
    expect(isRecoverableSandboxError(withinDepth)).toBe(true);

    const beyondDepth = new Error('wrap-8', { cause: withinDepth });
    expect(isRecoverableSandboxError(beyondDepth)).toBe(false);

    const wrappedFileMissing = new Error('wrapped file not found', {
      cause: new SandboxApiException({
        message: 'missing',
        statusCode: 404,
        error: { code: 'FILE_NOT_FOUND', message: 'missing' }
      })
    });
    expect(isRecoverableSandboxError(wrappedFileMissing)).toBe(false);
  });
});
