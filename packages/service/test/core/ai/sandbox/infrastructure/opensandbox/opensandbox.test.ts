import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class MockSandboxApiException extends Error {
    statusCode: number;
    error?: { code?: string; message?: string };
    constructor({
      message,
      statusCode = 500,
      error
    }: {
      message: string;
      statusCode?: number;
      error?: { code?: string; message?: string };
    }) {
      super(message);
      this.statusCode = statusCode;
      this.error = error;
    }
  }
  class MockSandboxReadyTimeoutException extends Error {
    cause?: unknown;
    constructor(input: string | { message?: string; cause?: unknown } = 'ready timeout') {
      const opts = typeof input === 'string' ? { message: input } : input;
      super(opts.message);
      this.cause = opts.cause;
    }
  }
  class MockSandboxUnhealthyException extends Error {
    cause?: unknown;
    constructor(input: string | { message?: string; cause?: unknown } = 'unhealthy') {
      const opts = typeof input === 'string' ? { message: input } : input;
      super(opts.message);
      this.cause = opts.cause;
    }
  }

  return {
    MockSandboxApiException,
    MockSandboxReadyTimeoutException,
    MockSandboxUnhealthyException,
    sandboxCreate: vi.fn(),
    sandboxConnect: vi.fn(),
    managerCreate: vi.fn(),
    managerListSandboxInfos: vi.fn(),
    managerGetSandboxInfo: vi.fn(),
    managerKillSandbox: vi.fn(),
    managerClose: vi.fn()
  };
});

vi.mock('@alibaba-group/opensandbox', () => ({
  ConnectionConfig: class ConnectionConfig {
    domain: string;
    protocol: string;
    apiKey?: string;
    headers: Record<string, string>;
    useServerProxy: boolean;
    requestTimeoutSeconds?: number;
    constructor(opts: {
      domain: string;
      protocol?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      useServerProxy?: boolean;
      requestTimeoutSeconds?: number;
    }) {
      this.domain = opts.domain;
      this.protocol = opts.protocol ?? (opts.domain.startsWith('http://') ? 'http' : 'https');
      this.apiKey = opts.apiKey;
      this.headers = opts.headers ?? {};
      this.useServerProxy = opts.useServerProxy ?? true;
      this.requestTimeoutSeconds = opts.requestTimeoutSeconds;
    }
    withTransportIfMissing() {
      return this;
    }
  },
  DEFAULT_EXECD_PORT: 44772,
  ExecutionEventDispatcher: class ExecutionEventDispatcher {
    private execution: any;
    private handlers: any;
    constructor(execution: any, handlers: any) {
      this.execution = execution;
      this.handlers = handlers;
    }
    async dispatch(event: any) {
      if (event.type === 'stdout') await this.handlers.onStdout?.({ text: event.text });
      if (event.type === 'stderr') await this.handlers.onStderr?.({ text: event.text });
      if (event.type === 'execution_complete') {
        this.execution.complete = { executionTimeMs: event.executionTimeMs ?? 5 };
      }
      if (event.type === 'error') {
        this.execution.error = {
          name: event.name ?? event.error?.ename ?? '',
          value: event.value ?? event.error?.evalue ?? '',
          exitCode: event.exitCode ?? event.error?.exit_code,
          traceback: event.traceback ?? event.error?.traceback ?? []
        };
      }
    }
  },
  SandboxApiException: mocks.MockSandboxApiException,
  SandboxReadyTimeoutException: mocks.MockSandboxReadyTimeoutException,
  SandboxUnhealthyException: mocks.MockSandboxUnhealthyException,
  Sandbox: {
    create: mocks.sandboxCreate,
    connect: mocks.sandboxConnect
  },
  SandboxManager: {
    create: (opts?: { connectionConfig?: unknown }) => {
      mocks.managerCreate(opts);
      return {
        listSandboxInfos: mocks.managerListSandboxInfos,
        getSandboxInfo: mocks.managerGetSandboxInfo,
        killSandbox: mocks.managerKillSandbox,
        close: mocks.managerClose
      };
    }
  }
}));

const resetTestSandboxConfig = () => {
  const snapshot = createDefaultInstanceConfig();
  snapshot.subservice.agentSandbox.enabled = true;
  Object.assign(snapshot.subservice.agentSandbox.opensandbox, {
    baseUrl: 'https://sandbox.example.com',
    apiKey: 'test-key',
    runtime: 'kubernetes',
    useServerProxy: true,
    image: 'fastgpt/sandbox:latest',
    cpuOvercommitFactor: 1,
    memoryOvercommitFactor: 1
  });
  Object.assign(snapshot.subservice.agentSandbox.common, {
    storageSizeGi: 10,
    cpuCount: 2,
    memoryMiB: 2048
  });
  (global as any).systemInstanceConfig = snapshot;
};
resetTestSandboxConfig();

import {
  CommandExecutionError,
  ConnectionError,
  isConfirmedSandboxUnavailableError,
  isRecoverableSandboxError,
  isSandboxContainerNotFoundApiError,
  isTransientSandboxConnectError,
  isUncertainControlPlaneError,
  SandboxNotFoundError,
  SandboxOutcomeUnknownError,
  SandboxStateError,
  toSafeSandboxErrorLog
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import {
  connectToOpenSandbox,
  createRuntimeOpenSandboxClient,
  disconnectSandbox,
  killManagedOpenSandboxById,
  listManagedOpenSandboxes
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';

const createSdkSandbox = (id = 'remote-1', metadata?: Record<string, string>) => ({
  id,
  getInfo: vi.fn(async () => ({
    id,
    image: { uri: 'fastgpt/sandbox:latest' },
    entrypoint: ['/usr/local/bin/entrypoint.sh'],
    metadata: metadata ?? { app: 'fastgpt', sessionId: 'sb-1' },
    status: { state: 'Running' },
    createdAt: new Date('2026-01-01T00:00:00.000Z')
  })),
  close: vi.fn(async () => undefined),
  kill: vi.fn(async () => undefined),
  getMetrics: vi.fn(async () => ({
    cpuCount: 1,
    cpuUsedPercentage: 5,
    memoryTotalMiB: 2048,
    memoryUsedMiB: 128,
    timestamp: 1_764_441_600_000
  })),
  patchMetadata: vi.fn(async (patch: Record<string, string | null>) => ({
    id,
    image: { uri: 'fastgpt/sandbox:latest' },
    entrypoint: ['/usr/local/bin/entrypoint.sh'],
    metadata: Object.fromEntries(
      Object.entries({ ...(metadata ?? { app: 'fastgpt', sessionId: 'sb-1' }), ...patch }).filter(
        (entry): entry is [string, string] => entry[1] !== null
      )
    ),
    status: { state: 'Running' },
    createdAt: new Date('2026-01-01T00:00:00.000Z')
  })),
  commands: {
    runStream: vi.fn(async function* () {
      yield { type: 'stdout', text: 'hello' };
      yield { type: 'execution_complete', executionTimeMs: 12 };
    }),
    interrupt: vi.fn(async () => undefined)
  },
  files: {
    writeFiles: vi.fn(),
    deleteFiles: vi.fn(),
    getFileInfo: vi.fn(),
    createDirectories: vi.fn(async () => undefined),
    replaceContentsDetailed: vi.fn()
  },
  getEndpoint: vi.fn()
});

describe('opensandbox client and lifecycle helpers', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetTestSandboxConfig();
    mocks.managerClose.mockResolvedValue(undefined);
    mocks.managerKillSandbox.mockResolvedValue(undefined);
  });

  it('creates a runtime container with sessionId, timeoutSeconds: null, 210s create vs 30s routine timeout, and AbortSignal/operationId without secureAccess', async () => {
    const sdkSandbox = createSdkSandbox('remote-1');
    const reboundSdkSandbox = createSdkSandbox('remote-1');
    mocks.sandboxCreate.mockResolvedValueOnce(sdkSandbox);
    mocks.sandboxConnect.mockResolvedValueOnce(reboundSdkSandbox);
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [],
      pagination: { hasNextPage: false }
    });

    const controller = new AbortController();
    const client = createRuntimeOpenSandboxClient({
      sandboxId: 'sb-1',
      volumes: [
        {
          name: 'workspace',
          pvc: { claimName: 'fastgpt-session-sb-1-abc' },
          mountPath: '/home/sandbox',
          readOnly: false
        }
      ]
    });

    await client.ensureRunning({ signal: controller.signal, operationId: 'op-create' });

    expect(mocks.managerCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionConfig: expect.objectContaining({ requestTimeoutSeconds: 30 })
      })
    );
    expect(mocks.sandboxCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'fastgpt/sandbox:latest',
        timeoutSeconds: null,
        signal: controller.signal,
        connectionConfig: expect.objectContaining({ requestTimeoutSeconds: 210 }),
        metadata: expect.objectContaining({
          app: 'fastgpt',
          sessionId: 'sb-1',
          operationId: 'op-create'
        })
      })
    );
    expect(mocks.sandboxConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'remote-1',
        skipHealthCheck: true,
        connectionConfig: expect.objectContaining({ requestTimeoutSeconds: 30 })
      })
    );
    expect(sdkSandbox.close).toHaveBeenCalledTimes(1);
    expect(mocks.sandboxCreate.mock.calls[0]?.[0]).not.toHaveProperty('secureAccess');
    expect(mocks.sandboxCreate.mock.calls[0]?.[0]).not.toHaveProperty('credentialProxy');
    expect(mocks.sandboxCreate.mock.calls[0]?.[0]?.resource).not.toHaveProperty(
      'ephemeral-storage'
    );
    expect(client.rootPath).toBe('/home/sandbox/workspace');
    expect(client.id).toBe('remote-1');
    expect(client.workspaceClaimName).toBe('fastgpt-session-sb-1-abc');
  });

  it('forwards credentialProxy to Sandbox.create in docker mode when enableUpstreamProxy is enabled', async () => {
    Object.assign(getTestInstanceConfig().subservice.agentSandbox.opensandbox, {
      runtime: 'docker',
      enableUpstreamProxy: true
    });
    mocks.sandboxCreate.mockResolvedValueOnce(createSdkSandbox('remote-proxy-1'));
    mocks.sandboxConnect.mockResolvedValueOnce(createSdkSandbox('remote-proxy-1'));

    await createRuntimeOpenSandboxClient({ sandboxId: 'sb-proxy-1' }).create();

    expect(mocks.sandboxCreate).toHaveBeenCalledWith(
      expect.objectContaining({ credentialProxy: { enabled: true } })
    );
  });

  it('fast-connects via remoteSandboxId without verifyHealth and maps 404 to SandboxNotFoundError', async () => {
    const sdkSandbox = createSdkSandbox('remote-99');
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);

    const client = await connectToOpenSandbox({
      sandboxId: 'sb-1',
      remoteSandboxId: 'remote-99'
    });
    expect(client.id).toBe('remote-99');
    expect(mocks.sandboxConnect).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxId: 'remote-99', skipHealthCheck: true })
    );

    mocks.sandboxConnect.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 })
    );
    await expect(
      connectToOpenSandbox({
        sandboxId: 'sb-1',
        remoteSandboxId: 'missing-id'
      })
    ).rejects.toBeInstanceOf(SandboxNotFoundError);

    mocks.sandboxConnect.mockRejectedValueOnce(
      new mocks.MockSandboxUnhealthyException('unhealthy')
    );
    await expect(
      connectToOpenSandbox({
        sandboxId: 'sb-1',
        remoteSandboxId: 'bad-id'
      })
    ).rejects.toBeInstanceOf(SandboxStateError);

    await disconnectSandbox(client);
    expect(sdkSandbox.close).toHaveBeenCalledTimes(1);
  });

  it('rejects verifyHealth connection when remote app label belongs to another app', async () => {
    mocks.managerGetSandboxInfo.mockResolvedValueOnce({
      id: 'remote-foreign',
      metadata: { app: 'other-app', sessionId: 'sb-1' },
      status: { state: 'Running' },
      createdAt: new Date()
    });

    await expect(
      connectToOpenSandbox({
        sandboxId: 'sb-1',
        remoteSandboxId: 'remote-foreign',
        verifyHealth: true
      })
    ).rejects.toThrow('OpenSandbox managed ownership mismatch');

    mocks.managerGetSandboxInfo.mockResolvedValueOnce({
      id: 'remote-unlabeled',
      metadata: { sessionId: 'sb-1' },
      status: { state: 'Running' },
      createdAt: new Date()
    });
    await expect(
      connectToOpenSandbox({
        sandboxId: 'sb-1',
        remoteSandboxId: 'remote-unlabeled',
        verifyHealth: true
      })
    ).rejects.toThrow('OpenSandbox managed ownership mismatch');
  });

  it('lists and kills only managed sandboxes matching fastgpt app metadata', async () => {
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'r-1',
          metadata: { app: 'fastgpt', sessionId: 'sb-1' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'r-foreign',
          metadata: { app: 'other-app', sessionId: 'sb-2' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'r-stopping',
          metadata: { app: 'fastgpt', sessionId: 'sb-3' },
          status: { state: 'Stopping' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });

    const items = await listManagedOpenSandboxes();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'r-1', sessionId: 'sb-1', state: 'Running' });

    mocks.managerGetSandboxInfo.mockResolvedValueOnce({
      id: 'r-foreign',
      metadata: { app: 'other-app', sessionId: 'sb-2' },
      status: { state: 'Running' },
      createdAt: new Date()
    });
    await expect(
      killManagedOpenSandboxById({ sessionId: 'sb-2', remoteSandboxId: 'r-foreign' })
    ).rejects.toThrow('OpenSandbox managed ownership mismatch');
    expect(mocks.managerKillSandbox).not.toHaveBeenCalled();

    mocks.managerGetSandboxInfo.mockResolvedValueOnce({
      id: 'r-1',
      metadata: { app: 'fastgpt', sessionId: 'sb-1' },
      status: { state: 'Running' },
      createdAt: new Date()
    });
    await killManagedOpenSandboxById({ sessionId: 'sb-1', remoteSandboxId: 'r-1' });
    expect(mocks.managerKillSandbox).toHaveBeenCalledWith('r-1');
  });

  it('merges data-plane endpoint headers via OpenSandbox createDataPlaneHeaders', async () => {
    const proxySandbox = createSdkSandbox('remote-proxy');
    proxySandbox.getEndpoint.mockResolvedValueOnce({
      endpoint: 'sandbox.example.com/proxy/1318',
      headers: { 'X-Sandbox-Token': 'ep-token' }
    });
    mocks.sandboxConnect.mockResolvedValueOnce(proxySandbox);

    getTestInstanceConfig().subservice.agentSandbox.opensandbox.useServerProxy = true;
    const proxyClient = await connectToOpenSandbox({
      sandboxId: 'sb-1',
      remoteSandboxId: 'remote-proxy'
    });
    await expect(proxyClient.getEndpoint(1318)).resolves.toEqual({
      host: 'sandbox.example.com',
      port: 1318,
      protocol: 'https',
      url: 'https://sandbox.example.com/proxy/1318',
      headers: {
        'OPEN-SANDBOX-API-KEY': 'test-key',
        'X-Sandbox-Token': 'ep-token'
      }
    });

    const directSandbox = createSdkSandbox('remote-direct');
    directSandbox.getEndpoint.mockResolvedValueOnce({
      endpoint: '10.0.0.5:1318',
      headers: { 'X-Sandbox-Token': 'direct-token' }
    });
    mocks.sandboxConnect.mockResolvedValueOnce(directSandbox);

    getTestInstanceConfig().subservice.agentSandbox.opensandbox.useServerProxy = false;
    const directClient = await connectToOpenSandbox({
      sandboxId: 'sb-2',
      remoteSandboxId: 'remote-direct'
    });
    await expect(directClient.getEndpoint(1318)).resolves.toEqual({
      host: '10.0.0.5',
      port: 1318,
      protocol: 'https',
      url: 'https://10.0.0.5:1318',
      headers: {
        'X-Sandbox-Token': 'direct-token'
      }
    });
  });

  it('preserves exact chunk boundaries without inserting newlines in execute output', async () => {
    const sdkSandbox = createSdkSandbox('remote-chunks');
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* () {
      yield { type: 'stdout', text: 'hel' };
      yield { type: 'stdout', text: 'lo\nwor' };
      yield { type: 'stdout', text: 'ld' };
      yield { type: 'stderr', text: 'warn-' };
      yield { type: 'stderr', text: '1' };
      yield { type: 'execution_complete', executionTimeMs: 5 };
    });
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-1',
      remoteSandboxId: 'remote-chunks'
    });

    const res = await client.execute('printf ...');
    expect(res).toMatchObject({
      stdout: 'hello\nworld',
      stderr: 'warn-1',
      exitCode: 0,
      durationMs: 5,
      truncated: false
    });
  });

  it('cleans up duplicate session containers even when killing a bound sandbox', async () => {
    const sdkSandbox = createSdkSandbox('remote-primary');
    let killedPrimary = false;
    sdkSandbox.kill.mockImplementationOnce(async () => {
      killedPrimary = true;
    });
    sdkSandbox.getInfo.mockImplementation(async () => {
      if (killedPrimary) {
        throw new mocks.MockSandboxApiException({
          message: 'sandbox not found',
          statusCode: 404,
          error: { code: 'KUBERNETES::SANDBOX_NOT_FOUND' }
        });
      }
      return {
        id: 'remote-primary',
        image: { uri: 'fastgpt/sandbox:latest' },
        entrypoint: ['/usr/local/bin/entrypoint.sh'],
        metadata: { app: 'fastgpt', sessionId: 'sb-1' },
        status: { state: 'Running' },
        createdAt: new Date('2026-01-01T00:00:00.000Z')
      };
    });
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);

    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-dup',
          metadata: { app: 'fastgpt', sessionId: 'sb-1' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    mocks.managerGetSandboxInfo
      .mockResolvedValueOnce({
        id: 'remote-dup',
        metadata: { app: 'fastgpt', sessionId: 'sb-1' },
        status: { state: 'Running' },
        createdAt: new Date('2026-01-01T00:00:00.000Z')
      })
      .mockRejectedValueOnce(
        new mocks.MockSandboxApiException({
          message: 'sandbox not found',
          statusCode: 404,
          error: { code: 'KUBERNETES::SANDBOX_NOT_FOUND' }
        })
      );

    const client = await connectToOpenSandbox({
      sandboxId: 'sb-1',
      remoteSandboxId: 'remote-primary'
    });
    await client.delete();

    expect(sdkSandbox.kill).toHaveBeenCalledTimes(1);
    expect(mocks.managerKillSandbox).toHaveBeenCalledTimes(1);
    expect(mocks.managerKillSandbox).toHaveBeenCalledWith('remote-dup');
    expect(client.id).toBeUndefined();
  });

  it('aborts delete without killing remote containers when signal is aborted', async () => {
    const sdkSandbox = createSdkSandbox('remote-abort');
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-abort',
      remoteSandboxId: 'remote-abort'
    });

    const preAborted = new AbortController();
    preAborted.abort(new Error('lease lost before delete'));
    await expect(client.delete({ signal: preAborted.signal })).rejects.toThrow(
      'lease lost before delete'
    );
    expect(sdkSandbox.kill).not.toHaveBeenCalled();
    expect(mocks.managerListSandboxInfos).not.toHaveBeenCalled();
    expect(mocks.managerKillSandbox).not.toHaveBeenCalled();

    const midController = new AbortController();
    const boundSandbox = createSdkSandbox('remote-mid');
    boundSandbox.getInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 })
    );
    mocks.sandboxConnect.mockResolvedValueOnce(boundSandbox);
    const midClient = await connectToOpenSandbox({
      sandboxId: 'sb-mid',
      remoteSandboxId: 'remote-mid'
    });
    mocks.managerListSandboxInfos.mockImplementationOnce(async () => {
      midController.abort(new Error('lease lost mid-delete'));
      return {
        items: [
          {
            id: 'remote-dup-mid',
            metadata: { app: 'fastgpt', sessionId: 'sb-mid' },
            status: { state: 'Running' },
            createdAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        pagination: { hasNextPage: false }
      };
    });

    await expect(midClient.delete({ signal: midController.signal })).rejects.toThrow(
      'lease lost mid-delete'
    );
    expect(mocks.managerKillSandbox).not.toHaveBeenCalled();
  });

  it('classifies uncertain control-plane transport errors accurately', () => {
    // 底层网络断连或网关 504 属于未决控制面异常
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', { cause: new TypeError('fetch failed') })
      )
    ).toBe(true);
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', {
          cause: new mocks.MockSandboxApiException({ message: 'Gateway Timeout', statusCode: 504 })
        })
      )
    ).toBe(true);
    // OpenSandbox 1.3.0 SDK 超时、SandboxOutcomeUnknownError、脱敏日志与 started 命令分类真值表
    const flags = (e: unknown) => [
      isConfirmedSandboxUnavailableError(e),
      isTransientSandboxConnectError(e),
      isRecoverableSandboxError(e)
    ];
    const sdkTimeout = new Error('[http] Request timed out (timeoutSeconds=30)');
    for (const e of [new Error('Redirect chain timed out (overallTimeoutMs=30000)'), sdkTimeout]) {
      expect(isUncertainControlPlaneError(new ConnectionError('c', { cause: e }))).toBe(true);
      expect(flags(e)).toEqual([false, true, true]);
    }
    const unknown = new SandboxOutcomeUnknownError('unknown', { cause: sdkTimeout });
    expect([unknown.reason, ...flags(unknown)]).toEqual([sdkTimeout.message, false, false, false]);
    const cmdErr = (o: { started?: boolean; cause?: Error }) =>
      new CommandExecutionError('Command execution failed: SECRET=1', {
        command: 'SECRET=1',
        ...o
      });
    expect(
      new SandboxOutcomeUnknownError('fb', { cause: cmdErr({ cause: new ConnectionError('5s') }) })
        .reason
    ).toBe('5s');
    expect(new SandboxOutcomeUnknownError('fb', { cause: cmdErr({}) }).reason).toBe('fb');
    expect(
      toSafeSandboxErrorLog(cmdErr({ started: true, cause: new TypeError('fetch failed') }))
    ).toEqual({ code: 'COMMAND_FAILED', stage: 'post_init', reason: 'fetch failed' });
    expect(isRecoverableSandboxError(new Error('Request timed out'))).toBe(false);
    expect(flags(cmdErr({ cause: new TypeError('fetch failed') }))).toEqual([false, true, true]);
    for (const cause of [new TypeError('fetch failed'), new SandboxNotFoundError('gone')]) {
      expect(flags(cmdErr({ started: true, cause }))).toEqual([false, false, false]);
    }

    // K8s POD_READY_TIMEOUT(504) 服务端已回滚 CR；已进入 waitUntilReady 轮询、4xx 拒绝或普通数据面异常均属于确定性状态
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', {
          cause: new mocks.MockSandboxApiException({
            message: 'Pod ready timeout',
            statusCode: 504,
            error: { code: 'KUBERNETES::POD_READY_TIMEOUT' }
          })
        })
      )
    ).toBe(false);
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', {
          cause: new mocks.MockSandboxReadyTimeoutException('ready timeout')
        })
      )
    ).toBe(false);
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', {
          cause: new mocks.MockSandboxApiException({ message: 'Invalid image', statusCode: 422 })
        })
      )
    ).toBe(false);
    expect(
      isUncertainControlPlaneError(
        new ConnectionError('Failed to create sandbox', { cause: new Error('unexpected') })
      )
    ).toBe(false);
    expect(isUncertainControlPlaneError(new Error('Sandbox restore HTTP failed (502)'))).toBe(
      false
    );
  });

  it('fences stale containers from superseded operations and reuses only matching operationId on ensureRunning', async () => {
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-late-old',
          metadata: { app: 'fastgpt', sessionId: 'sb-op', operationId: 'op-old' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    mocks.managerGetSandboxInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 })
    );
    const freshSdk = createSdkSandbox('remote-op-new', {
      app: 'fastgpt',
      sessionId: 'sb-op',
      operationId: 'op-new'
    });
    mocks.sandboxCreate.mockResolvedValueOnce(freshSdk);
    mocks.sandboxConnect.mockResolvedValueOnce(
      createSdkSandbox('remote-op-new', {
        app: 'fastgpt',
        sessionId: 'sb-op',
        operationId: 'op-new'
      })
    );

    const client = createRuntimeOpenSandboxClient({ sandboxId: 'sb-op' });
    await client.ensureRunning({ operationId: 'op-new' });

    expect(mocks.managerKillSandbox).toHaveBeenCalledTimes(1);
    expect(mocks.managerKillSandbox).toHaveBeenCalledWith('remote-late-old');
    expect(mocks.sandboxCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          app: 'fastgpt',
          sessionId: 'sb-op',
          operationId: 'op-new'
        })
      })
    );
    expect(client.id).toBe('remote-op-new');
    await disconnectSandbox(client);

    vi.clearAllMocks();
    mocks.managerClose.mockResolvedValue(undefined);
    mocks.managerKillSandbox.mockResolvedValue(undefined);
    const matchedSdk = createSdkSandbox('remote-op-match', {
      app: 'fastgpt',
      sessionId: 'sb-op-2',
      operationId: 'op-current'
    });
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-op-match',
          metadata: { app: 'fastgpt', sessionId: 'sb-op-2', operationId: 'op-current' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    mocks.sandboxConnect.mockResolvedValueOnce(matchedSdk);

    const reuseClient = createRuntimeOpenSandboxClient({ sandboxId: 'sb-op-2' });
    await reuseClient.ensureRunning({ operationId: 'op-current' });

    expect(mocks.managerKillSandbox).not.toHaveBeenCalled();
    expect(mocks.sandboxCreate).not.toHaveBeenCalled();
    expect(mocks.sandboxConnect).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxId: 'remote-op-match' })
    );
    await disconnectSandbox(reuseClient);
  });

  it('deletes legacy unlabeled containers only when allowLegacyUnlabeled is enabled', async () => {
    // Default delete(): strict listBySessionId returns [], direct getSandboxInfo sees unlabeled container and rejects
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [],
      pagination: { hasNextPage: false }
    });
    mocks.managerGetSandboxInfo.mockResolvedValueOnce({
      id: 'remote-legacy-unlabeled',
      metadata: { sessionId: 'sb-legacy' },
      status: { state: 'Running' },
      createdAt: new Date('2026-01-01T00:00:00.000Z')
    });

    const legacyClient = createRuntimeOpenSandboxClient({
      sandboxId: 'sb-legacy',
      remoteSandboxId: 'remote-legacy-unlabeled'
    });
    await expect(legacyClient.delete()).rejects.toThrow('OpenSandbox managed ownership mismatch');
    expect(mocks.managerListSandboxInfos).toHaveBeenLastCalledWith({
      metadata: { app: 'fastgpt', sessionId: 'sb-legacy' },
      pageSize: 100,
      page: 1
    });
    expect(mocks.managerKillSandbox).not.toHaveBeenCalled();

    // allowLegacyUnlabeled: true lists by sessionId without app filter and deletes the unlabeled container
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-legacy-unlabeled',
          metadata: { sessionId: 'sb-legacy' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    mocks.managerGetSandboxInfo
      .mockResolvedValueOnce({
        id: 'remote-legacy-unlabeled',
        metadata: { sessionId: 'sb-legacy' },
        status: { state: 'Running' },
        createdAt: new Date('2026-01-01T00:00:00.000Z')
      })
      .mockRejectedValueOnce(
        new mocks.MockSandboxApiException({
          message: 'sandbox not found',
          statusCode: 404,
          error: { code: 'DOCKER::SANDBOX_NOT_FOUND' }
        })
      );

    await legacyClient.delete({ allowLegacyUnlabeled: true });
    expect(mocks.managerListSandboxInfos).toHaveBeenLastCalledWith({
      metadata: { sessionId: 'sb-legacy' },
      pageSize: 100,
      page: 1
    });
    expect(mocks.managerKillSandbox).toHaveBeenCalledExactlyOnceWith('remote-legacy-unlabeled');
  });

  it('falls back to listBySessionId in getInfo, fails connectRunning on 404 remoteSandboxId, and forwards operationId on Stopped rebuild', async () => {
    mocks.managerGetSandboxInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 })
    );
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-replacement',
          image: { uri: 'fastgpt/sandbox:latest' },
          metadata: { app: 'fastgpt', sessionId: 'sb-stale' },
          status: { state: 'Running' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });

    const client = createRuntimeOpenSandboxClient({
      sandboxId: 'sb-stale',
      remoteSandboxId: 'remote-stale-gone'
    });
    const info = await client.getInfo();
    expect(info?.id).toBe('remote-replacement');
    expect(info?.image).toBe('fastgpt/sandbox:latest');
    expect(mocks.managerListSandboxInfos).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { app: 'fastgpt', sessionId: 'sb-stale' }
      })
    );

    mocks.managerGetSandboxInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 })
    );

    const connectClient = createRuntimeOpenSandboxClient({ sandboxId: 'sb-stale' });
    await expect(
      connectClient.connectRunning({
        verifyHealth: true,
        remoteSandboxId: 'remote-stale-gone'
      })
    ).rejects.toBeInstanceOf(SandboxNotFoundError);
    expect(mocks.sandboxConnect).not.toHaveBeenCalled();
    await disconnectSandbox(connectClient);

    // Stopped container with matching operationId must preserve operationId when resolveToRunning recreates.
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-stopping-same-op',
          metadata: { app: 'fastgpt', sessionId: 'sb-rebuild', operationId: 'op-keep' },
          status: { state: 'Paused' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    mocks.managerGetSandboxInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'gone', statusCode: 404 })
    );
    const rebuiltSdk = createSdkSandbox('remote-rebuilt-op', {
      app: 'fastgpt',
      sessionId: 'sb-rebuild',
      operationId: 'op-keep'
    });
    mocks.sandboxCreate.mockResolvedValueOnce(rebuiltSdk);
    mocks.sandboxConnect.mockResolvedValueOnce(
      createSdkSandbox('remote-rebuilt-op', {
        app: 'fastgpt',
        sessionId: 'sb-rebuild',
        operationId: 'op-keep'
      })
    );

    const rebuildClient = createRuntimeOpenSandboxClient({ sandboxId: 'sb-rebuild' });
    await rebuildClient.ensureRunning({ operationId: 'op-keep' });
    expect(mocks.managerKillSandbox).toHaveBeenCalledWith('remote-stopping-same-op');
    expect(mocks.sandboxCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          app: 'fastgpt',
          sessionId: 'sb-rebuild',
          operationId: 'op-keep'
        })
      })
    );
    await disconnectSandbox(rebuildClient);
    await disconnectSandbox(client);
  });

  it('preserves write order across mixed stream and inline entries and batches deleteFiles', async () => {
    const sdkSandbox = createSdkSandbox('remote-files');
    const writtenOrder: string[] = [];
    sdkSandbox.files.writeFiles.mockImplementation(async (entries: any[]) => {
      for (const entry of entries) {
        const isInline = typeof entry.data === 'string' || entry.data instanceof Uint8Array;
        if (!isInline) {
          for await (const _chunk of entry.data) {
            // Drain stream so streamedBytes accumulator runs
          }
        }
        writtenOrder.push(`${entry.path}:${isInline ? 'inline' : 'stream'}`);
      }
    });
    sdkSandbox.files.deleteFiles.mockResolvedValueOnce(undefined);
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);

    const client = await connectToOpenSandbox({
      sandboxId: 'sb-files',
      remoteSandboxId: 'remote-files'
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      }
    });

    const results = await client.writeFiles([
      { path: 'a.txt', data: 'first' },
      { path: 'a.txt', data: stream },
      { path: 'a.txt', data: 'last' }
    ]);
    expect(results.map((r) => r.bytesWritten)).toEqual([5, 3, 4]);
    expect(writtenOrder).toEqual([
      '/home/sandbox/workspace/a.txt:inline',
      '/home/sandbox/workspace/a.txt:stream',
      '/home/sandbox/workspace/a.txt:inline'
    ]);

    const delResults = await client.deleteFiles(['a.txt', 'b.txt']);
    expect(sdkSandbox.files.deleteFiles).toHaveBeenCalledTimes(1);
    expect(sdkSandbox.files.deleteFiles).toHaveBeenCalledWith([
      '/home/sandbox/workspace/a.txt',
      '/home/sandbox/workspace/b.txt'
    ]);
    expect(delResults).toEqual([
      { path: '/home/sandbox/workspace/a.txt', success: true, error: null },
      { path: '/home/sandbox/workspace/b.txt', success: true, error: null }
    ]);

    await disconnectSandbox(client);
  });

  it('preserves transient 503/POD_IP_NOT_AVAILABLE readiness timeouts as ConnectionError and only maps confirmed non-dir workspace probes to SandboxStateError', async () => {
    const runningInfo = (id: string) => ({
      id,
      metadata: { app: 'fastgpt', sessionId: 'sb-err' },
      status: { state: 'Running' },
      createdAt: new Date()
    });

    // 1. connect() 遇到 503 / POD_IP_NOT_AVAILABLE / 无确认结果的 SandboxReadyTimeoutException 时必须抛 ConnectionError，不可误判为死亡
    for (const timeoutErr of [
      new mocks.MockSandboxReadyTimeoutException({
        message: 'Health check timed out',
        cause: new mocks.MockSandboxApiException({
          message: 'Service Unavailable',
          statusCode: 503
        })
      }),
      new mocks.MockSandboxReadyTimeoutException({
        message: 'Endpoint timed out',
        cause: new mocks.MockSandboxApiException({
          message: 'Pod IP not available',
          statusCode: 404,
          error: { code: 'KUBERNETES::POD_IP_NOT_AVAILABLE' }
        })
      }),
      new mocks.MockSandboxReadyTimeoutException({ message: 'ready budget expired' }),
      new mocks.MockSandboxUnhealthyException({
        message: 'Unhealthy probe error',
        cause: new mocks.MockSandboxApiException({
          message: 'Service Unavailable',
          statusCode: 503
        })
      })
    ]) {
      mocks.managerGetSandboxInfo.mockResolvedValueOnce(runningInfo('remote-503'));
      mocks.sandboxConnect.mockRejectedValueOnce(timeoutErr);

      const err = await connectToOpenSandbox({
        sandboxId: 'sb-err',
        remoteSandboxId: 'remote-503',
        verifyHealth: true
      }).catch((caught) => caught);

      expect(err).toBeInstanceOf(ConnectionError);
      expect(isConfirmedSandboxUnavailableError(err)).toBe(false);
      expect(isTransientSandboxConnectError(err)).toBe(true);
    }

    // 2. 只有探测真实收到非目录响应返回 false 导致 SandboxReadyTimeoutException 时，才映射为保留 cause 的 SandboxStateError
    const nonDirSdk = createSdkSandbox('remote-nondir', {
      app: 'fastgpt',
      sessionId: 'sb-err'
    });
    nonDirSdk.files.getFileInfo.mockResolvedValueOnce({
      '/home/sandbox/workspace': { type: 'file' }
    });
    mocks.managerGetSandboxInfo.mockResolvedValueOnce(runningInfo('remote-nondir'));
    mocks.sandboxConnect.mockImplementationOnce(
      async (opts: { healthCheck?: (sbx: any) => Promise<boolean> }) => {
        const healthy = await opts.healthCheck?.(nonDirSdk);
        expect(healthy).toBe(false);
        throw new mocks.MockSandboxReadyTimeoutException(
          'Health check returned false continuously.'
        );
      }
    );

    const stateErr = await connectToOpenSandbox({
      sandboxId: 'sb-err',
      remoteSandboxId: 'remote-nondir',
      verifyHealth: true
    }).catch((caught) => caught);
    expect(stateErr).toBeInstanceOf(SandboxStateError);
    expect(stateErr.cause).toBeInstanceOf(mocks.MockSandboxReadyTimeoutException);
    expect(isConfirmedSandboxUnavailableError(stateErr)).toBe(true);

    // 3. FILE_NOT_FOUND(404) 与 POD_IP_NOT_AVAILABLE(404) 绝不命中已确认容器失效
    expect(
      isConfirmedSandboxUnavailableError(
        new mocks.MockSandboxApiException({
          message: 'missing file',
          statusCode: 404,
          error: { code: 'FILE_NOT_FOUND' }
        })
      )
    ).toBe(false);
    expect(
      isConfirmedSandboxUnavailableError(
        new mocks.MockSandboxApiException({
          message: 'pod ip pending',
          statusCode: 404,
          error: { code: 'KUBERNETES::POD_IP_NOT_AVAILABLE' }
        })
      )
    ).toBe(false);
  });

  it('distinguishes bound workspace probe 503 vs non-dir false vs FILE_NOT_FOUND, and releases stale bound handles on remoteSandboxId change', async () => {
    const boundSdk = createSdkSandbox('remote-1', { app: 'fastgpt', sessionId: 'sb-bound' });
    boundSdk.getInfo.mockResolvedValue({
      id: 'remote-1',
      image: { uri: 'fastgpt/sandbox:latest' },
      entrypoint: ['/usr/local/bin/entrypoint.sh'],
      metadata: { app: 'fastgpt', sessionId: 'sb-bound' },
      status: { state: 'Running' },
      createdAt: new Date()
    });
    mocks.sandboxConnect.mockResolvedValueOnce(boundSdk);

    const client = await connectToOpenSandbox({
      sandboxId: 'sb-bound',
      remoteSandboxId: 'remote-1'
    });

    // 已绑定客户端探测 503 -> ConnectionError（保留运行容器）
    boundSdk.files.getFileInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({ message: 'Service Unavailable', statusCode: 503 })
    );
    const err503 = await client.connectRunning({ verifyHealth: true }).catch((caught) => caught);
    expect(err503).toBeInstanceOf(ConnectionError);
    expect(isConfirmedSandboxUnavailableError(err503)).toBe(false);
    expect(isTransientSandboxConnectError(err503)).toBe(true);

    // 已绑定客户端遇到 FILE_NOT_FOUND 视为工作区目录尚未创建，健康通过
    boundSdk.files.getFileInfo.mockRejectedValueOnce(
      new mocks.MockSandboxApiException({
        message: 'missing dir',
        statusCode: 404,
        error: { code: 'FILE_NOT_FOUND' }
      })
    );
    await expect(client.connectRunning({ verifyHealth: true })).resolves.toBeUndefined();

    // 当权威 remoteSandboxId 切换到新代次容器时，必须先释放旧 boundSandbox 再连接新容器
    const nextSdk = createSdkSandbox('remote-2', { app: 'fastgpt', sessionId: 'sb-bound' });
    mocks.sandboxConnect.mockResolvedValueOnce(nextSdk);
    await client.connectRunning({ remoteSandboxId: 'remote-2' });
    expect(boundSdk.close).toHaveBeenCalledTimes(1);
    expect(client.id).toBe('remote-2');
    expect(mocks.sandboxConnect).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxId: 'remote-2', skipHealthCheck: true })
    );

    // 对新绑定句柄，若 getFileInfo 明确返回非目录条目则抛 SandboxStateError 并释放绑定
    nextSdk.getInfo.mockResolvedValueOnce({
      id: 'remote-2',
      image: { uri: 'fastgpt/sandbox:latest' },
      entrypoint: ['/usr/local/bin/entrypoint.sh'],
      metadata: { app: 'fastgpt', sessionId: 'sb-bound' },
      status: { state: 'Running' },
      createdAt: new Date()
    });
    nextSdk.files.getFileInfo.mockResolvedValueOnce({
      '/home/sandbox/workspace': { type: 'file' }
    });
    await expect(client.connectRunning({ verifyHealth: true })).rejects.toBeInstanceOf(
      SandboxStateError
    );
    expect(nextSdk.close).toHaveBeenCalledTimes(1);
  });

  it('calls commands.interrupt with init commandId and aborts promptly when caller signal aborts', async () => {
    const sdkSandbox = createSdkSandbox('remote-interrupt');
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* (
      _cmd: string,
      _opts: unknown,
      streamSignal?: AbortSignal
    ) {
      yield { type: 'init', text: 'cmd-stop-1' };
      await new Promise<never>((_, reject) => {
        if (streamSignal?.aborted) {
          reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        streamSignal?.addEventListener(
          'abort',
          () => reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-interrupt',
      remoteSandboxId: 'remote-interrupt'
    });

    const controller = new AbortController();
    const execPromise = client.execute('curl https://slow.example', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error('user paused'));

    await expect(execPromise).rejects.toBeInstanceOf(CommandExecutionError);
    expect(sdkSandbox.commands.interrupt).toHaveBeenCalledTimes(1);
    expect(sdkSandbox.commands.interrupt).toHaveBeenCalledWith('cmd-stop-1');
  });

  it('does not call commands.interrupt on normal completion and tolerates interrupt failure on abort', async () => {
    const sdkSandbox = createSdkSandbox('remote-interrupt-err');
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-normal',
      remoteSandboxId: 'remote-interrupt-err'
    });

    await expect(client.execute('echo ok')).resolves.toMatchObject({
      exitCode: 0,
      stdout: 'hello'
    });
    expect(sdkSandbox.commands.interrupt).not.toHaveBeenCalled();

    const controller = new AbortController();
    sdkSandbox.commands.interrupt.mockRejectedValueOnce(new Error('interrupt transport failed'));
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* () {
      yield { type: 'init', text: 'cmd-stop-err' };
      controller.abort(new Error('user stopped'));
    });

    await expect(client.execute('sleep 10', { signal: controller.signal })).rejects.toBeInstanceOf(
      CommandExecutionError
    );
    expect(sdkSandbox.commands.interrupt).toHaveBeenCalledWith('cmd-stop-err');
  });

  it('returns promptly when aborted before init and still interrupts once init arrives', async () => {
    const sdkSandbox = createSdkSandbox('remote-pre-init');
    let emitInit: (() => void) | undefined;
    let capturedStreamSignal: AbortSignal | undefined;

    sdkSandbox.commands.runStream.mockImplementationOnce(async function* (
      _cmd: string,
      _opts: unknown,
      streamSignal?: AbortSignal
    ) {
      capturedStreamSignal = streamSignal;
      await new Promise<void>((resolve) => {
        emitInit = resolve;
      });
      yield { type: 'init', text: 'cmd-pre-init' };
      await new Promise<never>((_, reject) => {
        if (streamSignal?.aborted) {
          reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        streamSignal?.addEventListener(
          'abort',
          () => reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-pre-init',
      remoteSandboxId: 'remote-pre-init'
    });

    const controller = new AbortController();
    const execPromise = client.execute('sleep 30', { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error('user cancelled early'));

    await expect(execPromise).rejects.toBeInstanceOf(CommandExecutionError);
    expect(capturedStreamSignal?.aborted).toBe(false);
    expect(sdkSandbox.commands.interrupt).not.toHaveBeenCalled();

    emitInit?.();
    await vi.waitFor(() => {
      expect(sdkSandbox.commands.interrupt).toHaveBeenCalledWith('cmd-pre-init');
      expect(capturedStreamSignal?.aborted).toBe(true);
    });
  });

  it('passes default 600s command timeout and bounds pre-init cleanup when init never arrives', async () => {
    const sdkSandbox = createSdkSandbox('remote-pre-init-timeout');
    let capturedOpts: Record<string, unknown> | undefined;
    let capturedStreamSignal: AbortSignal | undefined;

    sdkSandbox.commands.runStream.mockImplementationOnce(async function* (
      _cmd: string,
      opts: Record<string, unknown>,
      streamSignal?: AbortSignal
    ) {
      capturedOpts = opts;
      capturedStreamSignal = streamSignal;
      await new Promise<never>((_, reject) => {
        if (streamSignal?.aborted) {
          reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        streamSignal?.addEventListener(
          'abort',
          () => reject(streamSignal.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-pre-init-timeout',
      remoteSandboxId: 'remote-pre-init-timeout'
    });

    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const execPromise = client.execute('sleep 30', { signal: controller.signal });
      await Promise.resolve();
      expect(capturedOpts).toMatchObject({ timeoutSeconds: 600 });

      controller.abort(new Error('network blackhole'));
      await expect(execPromise).rejects.toBeInstanceOf(CommandExecutionError);
      expect(capturedStreamSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(capturedStreamSignal?.aborted).toBe(true);
      expect(sdkSandbox.commands.interrupt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps Terminated to Stopped so ensureRunning kills and recreates, and tolerates Failed/Terminated polls while waiting for deletion', async () => {
    // 1. K8s BatchSandbox Completed / SANDBOX_EXPIRED / Docker exit-0 -> Terminated -> Stopped -> kill & recreate
    mocks.managerListSandboxInfos.mockResolvedValueOnce({
      items: [
        {
          id: 'remote-terminated',
          metadata: { app: 'fastgpt', sessionId: 'sb-term', operationId: 'op-term' },
          status: { state: 'Terminated', reason: 'SANDBOX_COMPLETED' },
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      pagination: { hasNextPage: false }
    });
    // Deletion poll sees Failed once before 404 arrives: waitUntilState({ expected: ['UnExist'] }) must NOT throw ConnectionError.
    mocks.managerGetSandboxInfo
      .mockResolvedValueOnce({
        id: 'remote-terminated',
        metadata: { app: 'fastgpt', sessionId: 'sb-term', operationId: 'op-term' },
        status: { state: 'Failed', message: 'pod terminating' },
        createdAt: new Date('2026-01-01T00:00:00.000Z')
      })
      .mockRejectedValueOnce(
        new mocks.MockSandboxApiException({
          message: 'gone',
          statusCode: 404,
          error: { code: 'KUBERNETES::SANDBOX_NOT_FOUND' }
        })
      );
    const freshSdk = createSdkSandbox('remote-term-new', {
      app: 'fastgpt',
      sessionId: 'sb-term',
      operationId: 'op-term'
    });
    mocks.sandboxCreate.mockResolvedValueOnce(freshSdk);
    mocks.sandboxConnect.mockResolvedValueOnce(
      createSdkSandbox('remote-term-new', {
        app: 'fastgpt',
        sessionId: 'sb-term',
        operationId: 'op-term'
      })
    );

    vi.useFakeTimers();
    try {
      const client = createRuntimeOpenSandboxClient({ sandboxId: 'sb-term' });
      const promise = client.ensureRunning({ operationId: 'op-term' });
      await vi.advanceTimersByTimeAsync(250);
      await promise;

      expect(mocks.managerKillSandbox).toHaveBeenCalledWith('remote-terminated');
      expect(mocks.sandboxCreate).toHaveBeenCalledTimes(1);
      expect(client.id).toBe('remote-term-new');
      await disconnectSandbox(client);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tightens 404 classification to exclude Starlette GENERAL::UNKNOWN_ERROR and non-sandbox 404s', () => {
    for (const code of [
      'SANDBOX_NOT_FOUND',
      'DOCKER::SANDBOX_NOT_FOUND',
      'KUBERNETES::SANDBOX_NOT_FOUND',
      'FSB::SANDBOX_NOT_FOUND'
    ]) {
      expect(
        isSandboxContainerNotFoundApiError(
          new mocks.MockSandboxApiException({
            message: 'sandbox missing',
            statusCode: 404,
            error: { code }
          })
        )
      ).toBe(true);
    }

    // Plain-text ingress 404 (UNEXPECTED_RESPONSE / no structured code) remains treated as missing sandbox.
    expect(
      isSandboxContainerNotFoundApiError(
        new mocks.MockSandboxApiException({
          message: 'OpenSandbox Ingress: sandbox not found',
          statusCode: 404,
          error: { code: 'UNEXPECTED_RESPONSE' }
        })
      )
    ).toBe(true);

    // OpenSandbox 1.3.0 Starlette route 404 and non-sandbox resource 404s must NOT classify as missing sandbox.
    for (const code of [
      'GENERAL::UNKNOWN_ERROR',
      'FILE_NOT_FOUND',
      'KUBERNETES::POD_IP_NOT_AVAILABLE',
      'VOLUME::PVC_NOT_FOUND',
      'KUBERNETES::POOL_NOT_FOUND',
      'SESSION_NOT_FOUND'
    ]) {
      expect(
        isSandboxContainerNotFoundApiError(
          new mocks.MockSandboxApiException({
            message: 'Not Found',
            statusCode: 404,
            error: { code }
          })
        )
      ).toBe(false);
    }
  });

  it('forwards patchMetadata to the bound SDK sandbox and rejects when unbound', async () => {
    const unbound = createRuntimeOpenSandboxClient({ sandboxId: 'sb-unbound' });
    await expect(unbound.patchMetadata({ k: 'v' })).rejects.toBeInstanceOf(SandboxStateError);

    const sdkSandbox = createSdkSandbox('remote-patch-1');
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-patch',
      remoteSandboxId: 'remote-patch-1'
    });

    const updated = await client.patchMetadata({ 'fastgpt.io/nudge': '2gi-1', old: null });
    expect(sdkSandbox.patchMetadata).toHaveBeenCalledExactlyOnceWith({
      'fastgpt.io/nudge': '2gi-1',
      old: null
    });
    expect(updated).toMatchObject({
      id: 'remote-patch-1',
      status: { state: 'Running' },
      metadata: { app: 'fastgpt', sessionId: 'sb-1', 'fastgpt.io/nudge': '2gi-1' }
    });

    await disconnectSandbox(client);
  });

  it('surfaces CommandTimeout and non-numeric execution errors in stderr without duplicating numeric exit codes', async () => {
    const sdkSandbox = createSdkSandbox('remote-exec-errors');
    mocks.sandboxConnect.mockResolvedValueOnce(sdkSandbox);
    const client = await connectToOpenSandbox({
      sandboxId: 'sb-exec-errors',
      remoteSandboxId: 'remote-exec-errors'
    });

    // 1. Foreground CommandTimeout (OpenSandbox 1.3.0): exitCode=-1 + timeout traceback surfaced in stderr.
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* () {
      yield { type: 'stdout', text: 'partial' };
      yield {
        type: 'error',
        name: 'CommandTimeout',
        value: '-1',
        exitCode: -1,
        traceback: ['command timed out after 5s: signal: killed']
      };
    });
    await expect(client.execute('sleep 30')).resolves.toMatchObject({
      stdout: 'partial',
      stderr: 'CommandTimeout: command timed out after 5s: signal: killed',
      exitCode: -1
    });

    // 2. Process start / non-exitCoder error: exitCode=null + non-numeric error surfaced in stderr.
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* () {
      yield {
        type: 'error',
        name: 'CommandExecError',
        value: 'fork/exec /bin/bash: no such file or directory',
        traceback: ['fork/exec /bin/bash: no such file or directory']
      };
    });
    await expect(client.execute('bad')).resolves.toMatchObject({
      stdout: '',
      stderr: 'CommandExecError: fork/exec /bin/bash: no such file or directory',
      exitCode: null
    });

    // 3. Normal non-zero exit: stderr stays clean without appending numeric exit code.
    sdkSandbox.commands.runStream.mockImplementationOnce(async function* () {
      yield { type: 'stderr', text: 'boom' };
      yield {
        type: 'error',
        name: 'CommandExecError',
        value: '2',
        exitCode: 2,
        traceback: ['exit status 2']
      };
    });
    await expect(client.execute('exit 2')).resolves.toMatchObject({
      stdout: '',
      stderr: 'boom',
      exitCode: 2
    });

    await disconnectSandbox(client);
  });

  it('keeps the create sandbox handle when post-create rebind fails without abort', async () => {
    const createdSdk = createSdkSandbox('remote-rebind-fallback');
    mocks.sandboxCreate.mockResolvedValueOnce(createdSdk);
    mocks.sandboxConnect.mockRejectedValueOnce(new Error('rebind temporary error'));

    const client = createRuntimeOpenSandboxClient({ sandboxId: 'sb-rebind-fallback' });
    await expect(client.create()).resolves.toBeUndefined();
    expect(client.id).toBe('remote-rebind-fallback');
    expect(createdSdk.close).not.toHaveBeenCalled();
    await disconnectSandbox(client);
  });
  describe('execute phase watchdog and replaceContent replay safety', () => {
    const gen = (events: Record<string, unknown>[], err?: Error) =>
      async function* () {
        for (const ev of events) yield ev;
        if (err) throw err;
      };
    const mockHanging = (
      sdk: ReturnType<typeof createSdkSandbox>,
      opts: {
        delayMs?: number;
        gate?: Promise<void>;
        events?: Record<string, unknown>[];
        onSig?: (s?: AbortSignal) => void;
      } = {}
    ) =>
      sdk.commands.runStream.mockImplementationOnce(async function* (_c, _o, s?: AbortSignal) {
        opts.onSig?.(s);
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        if (opts.gate) await opts.gate;
        for (const ev of opts.events ?? []) yield ev;
        await new Promise<never>((_, rej) => {
          const fail = () => rej(s?.reason ?? new DOMException('Aborted', 'AbortError'));
          if (s?.aborted) return fail();
          s?.addEventListener('abort', fail, { once: true });
        });
      });
    const connectClient = async (sdk: ReturnType<typeof createSdkSandbox>) => {
      mocks.sandboxConnect.mockResolvedValueOnce(sdk);
      return connectToOpenSandbox({ sandboxId: `sb-${sdk.id}`, remoteSandboxId: sdk.id });
    };

    afterEach(() => vi.useRealTimers());

    it('cleans timers, bounds 5s pre-init watchdog with late-init interrupt, and classifies EOF/drop/404', async () => {
      const sdk = createSdkSandbox('rw-1');
      const client = await connectClient(sdk);
      vi.useFakeTimers();

      expect(await client.execute('echo ok', { timeoutMs: 20_000 })).toMatchObject({ exitCode: 0 });
      expect(vi.getTimerCount()).toBe(0);

      const eof = 'OpenSandbox command stream ended without a terminal event';
      const cases = [
        [
          [{ type: 'init', text: 'c1' }],
          new TypeError('fetch failed'),
          'make --sec=1',
          'fetch failed',
          true,
          1
        ],
        [[{ type: 'init', text: 'c2' }], undefined, 'unzip sec.zip', eof, true, 1],
        [[], undefined, 'zip_path=./sec.zip', eof, false, 0]
      ] as const;
      for (const [events, throwErr, cmd, reason, started, interrupts] of cases) {
        sdk.commands.interrupt.mockClear();
        sdk.commands.runStream.mockImplementationOnce(gen([...events], throwErr));
        const err = await client.execute(cmd).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxOutcomeUnknownError);
        expect([err.reason, err.cause.started, isRecoverableSandboxError(err)]).toEqual([
          reason,
          started,
          false
        ]);
        expect(err.reason).not.toContain(cmd);
        expect(sdk.commands.interrupt).toHaveBeenCalledTimes(interrupts);
      }

      sdk.commands.runStream
        .mockImplementationOnce(gen([]))
        .mockImplementationOnce(gen([{ type: 'init', text: 'c3' }], new TypeError('fetch failed')))
        .mockImplementationOnce(gen([], new SandboxNotFoundError('gone')));
      expect(await client.execute('rg', { idempotent: true }).catch((e) => e)).toMatchObject({
        started: false
      });
      const idemDrop = await client.execute('rg', { idempotent: true }).catch((e) => e);
      expect([idemDrop.started, isRecoverableSandboxError(idemDrop)]).toEqual([true, false]);
      expect(isConfirmedSandboxUnavailableError(await client.execute('once').catch((e) => e))).toBe(
        true
      );

      const sigs: Array<AbortSignal | undefined> = [];
      const late = Promise.withResolvers<void>();
      mockHanging(sdk, { onSig: (s) => sigs.push(s) });
      mockHanging(sdk, { onSig: (s) => sigs.push(s) });
      mockHanging(sdk, {
        gate: late.promise,
        events: [{ type: 'init', text: 'late' }],
        onSig: (s) => sigs.push(s)
      });

      const shortP = client.execute('echo short', { timeoutMs: 1_000 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(sigs[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const shortErr = await shortP;
      expect(shortErr).toBeInstanceOf(SandboxOutcomeUnknownError);
      expect([
        isRecoverableSandboxError(shortErr),
        isRecoverableSandboxError(shortErr.cause)
      ]).toEqual([false, true]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sigs[0]?.aborted).toBe(true);

      const idemP = client.execute('rg', { idempotent: true }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(isRecoverableSandboxError(await idemP)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);

      const lateP = client.execute('echo late').catch((e) => e);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await lateP).toBeInstanceOf(SandboxOutcomeUnknownError);
      await disconnectSandbox(client);
      late.resolve();
      await vi.waitFor(() =>
        expect([sdk.commands.interrupt.mock.calls.at(-1)?.[0], sigs[2]?.aborted]).toEqual([
          'late',
          true
        ])
      );
    });

    it('arms post-init deadline (timeout + 1s), preserves output, and lets caller abort win in both phases', async () => {
      const sdk = createSdkSandbox('rw-deadline');
      let stalledSig: AbortSignal | undefined;
      mockHanging(sdk, {
        delayMs: 4_000,
        events: [
          { type: 'init', text: 's1' },
          { type: 'stdout', text: 'out\n' },
          { type: 'stderr', text: 'err' }
        ],
        onSig: (s) => (stalledSig = s)
      });
      mockHanging(sdk);
      mockHanging(sdk, { events: [{ type: 'init', text: 'r1' }] });
      const client = await connectClient(sdk);
      vi.useFakeTimers();

      let settled = false;
      const stalled = client
        .execute('sleep 60', { timeoutMs: 20_000 })
        .finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(24_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await stalled).toEqual({
        stdout: 'out\n',
        stderr: 'err\nCommandTimeout: command timed out after 20s',
        exitCode: -1,
        truncated: false
      });
      expect(sdk.commands.interrupt).toHaveBeenCalledExactlyOnceWith('s1');
      expect(stalledSig?.aborted).toBe(true);

      for (const started of [false, true]) {
        const ctrl = new AbortController();
        const errP = client
          .execute('sleep 30', { timeoutMs: 20_000, signal: ctrl.signal })
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(1_000);
        ctrl.abort(new Error('stopped'));
        const err = await errP;
        expect(err).toMatchObject({
          name: 'CommandExecutionError',
          started,
          cause: { message: 'stopped' }
        });
        expect(isRecoverableSandboxError(err)).toBe(false);
      }
      expect(sdk.commands.interrupt).toHaveBeenCalledWith('r1');
      await disconnectSandbox(client);
    });

    it('guards replaceContent against batch-0 transient errors and post-commit 404s', async () => {
      const sdk = createSdkSandbox('rw-replace');
      const client = await connectClient(sdk);
      const entry = { path: '/home/sandbox/workspace/a.txt', oldContent: 'a', newContent: 'b' };

      for (const transient of [
        new Error('[http] Request timed out (timeoutSeconds=30)'),
        new Error('Redirect chain timed out (overallTimeoutMs=30000)'),
        Object.assign(new Error('hang up'), { code: 'ECONNRESET' })
      ]) {
        sdk.files.replaceContentsDetailed.mockRejectedValueOnce(transient);
        const err = await client.replaceContent([entry]).catch((e) => e);
        expect(err).toBeInstanceOf(SandboxOutcomeUnknownError);
        expect(err.partialResults).toEqual([{ path: entry.path, status: 'unknown' }]);
        expect(isRecoverableSandboxError(err.cause)).toBe(true);
      }

      sdk.files.replaceContentsDetailed.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
      await expect(client.replaceContent([entry])).rejects.toBeInstanceOf(SandboxNotFoundError);

      sdk.files.replaceContentsDetailed
        .mockResolvedValueOnce([{ path: entry.path, replacedCount: 1 }])
        .mockRejectedValueOnce(
          new mocks.MockSandboxApiException({
            message: '404',
            statusCode: 404,
            error: { code: 'KUBERNETES::SANDBOX_NOT_FOUND' }
          })
        );
      const mid = await client.replaceContent([entry, entry, entry]).catch((e) => e);
      expect(mid).toBeInstanceOf(SandboxOutcomeUnknownError);
      expect(mid.partialResults).toEqual([
        { path: entry.path, status: 'replaced', replacedCount: 1 },
        { path: entry.path, status: 'unknown' },
        { path: entry.path, status: 'skipped' }
      ]);
      await disconnectSandbox(client);
    });
  });

  it('aborts getInfo before session fallback, cancels getMetrics, and closes late-resolved connect handles without leaking', async () => {
    // 1. getInfo: signal aborted while getSandboxInfo is pending -> rejects immediately and NEVER issues listSandboxInfos after a late 404.
    let rejectDirectInfo!: (err: unknown) => void;
    mocks.managerGetSandboxInfo.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDirectInfo = reject;
        })
    );
    const infoController = new AbortController();
    const infoClient = createRuntimeOpenSandboxClient({
      sandboxId: 'sb-abort-info',
      remoteSandboxId: 'remote-abort-1'
    });
    const infoPromise = infoClient.getInfo({ signal: infoController.signal });
    await Promise.resolve();
    infoController.abort(new Error('probe deadline exceeded'));
    await expect(infoPromise).rejects.toThrow('probe deadline exceeded');

    // Even when the late direct lookup settles with 404, listSandboxInfos must NOT be called.
    rejectDirectInfo(new mocks.MockSandboxApiException({ message: 'not found', statusCode: 404 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.managerListSandboxInfos).not.toHaveBeenCalled();
    await disconnectSandbox(infoClient);

    // 2. connectToOpenSandbox: forwards signal to Sandbox.connect and closes SDK handle when signal aborts as connect resolves.
    const lateSdk = createSdkSandbox('remote-late-connect');
    const connectController = new AbortController();
    mocks.sandboxConnect.mockImplementationOnce(async (opts: { signal?: AbortSignal }) => {
      expect(opts.signal).toBe(connectController.signal);
      connectController.abort(new Error('connect deadline exceeded'));
      return lateSdk;
    });
    await expect(
      connectToOpenSandbox({
        sandboxId: 'sb-abort-connect',
        remoteSandboxId: 'remote-late-connect',
        verifyHealth: false,
        signal: connectController.signal
      })
    ).rejects.toThrow('connect deadline exceeded');
    expect(lateSdk.close).toHaveBeenCalledTimes(1);

    // 3. getMetrics: skips SDK call on pre-aborted signal and rejects promptly when signal aborts mid-flight.
    const metricsSdk = createSdkSandbox('remote-abort-metrics');
    mocks.sandboxConnect.mockResolvedValueOnce(metricsSdk);
    const metricsClient = await connectToOpenSandbox({
      sandboxId: 'sb-abort-metrics',
      remoteSandboxId: 'remote-abort-metrics',
      verifyHealth: false
    });
    const preAbortedMetrics = new AbortController();
    preAbortedMetrics.abort(new Error('metrics pre-aborted'));
    await expect(metricsClient.getMetrics({ signal: preAbortedMetrics.signal })).rejects.toThrow(
      'metrics pre-aborted'
    );
    expect(metricsSdk.getMetrics).not.toHaveBeenCalled();

    metricsSdk.getMetrics.mockReturnValueOnce(new Promise(() => {}));
    const metricsController = new AbortController();
    const metricsPromise = metricsClient.getMetrics({ signal: metricsController.signal });
    metricsController.abort(new Error('metrics deadline exceeded'));
    await expect(metricsPromise).rejects.toThrow('metrics deadline exceeded');
    await disconnectSandbox(metricsClient);
  });
});
