import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { RedisLeaseWaitTimeoutError } from '@fastgpt/dal/redis/caches/lease';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  SandboxLifecycleStateError,
  SandboxOperationConflictError
} from '@fastgpt/service/core/ai/sandbox/application/lifecycle/error';
import { CommandExecutionError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const mocks = vi.hoisted(() => {
  const span = {
    setAttribute: vi.fn(),
    recordException: vi.fn(),
    setStatus: vi.fn(),
    end: vi.fn()
  };
  return {
    span,
    setSpanError: vi.fn(),
    withActiveSpan: vi.fn(
      async (
        options: { shouldRecordError?: (error: unknown) => boolean },
        callback: (s: typeof span) => Promise<unknown>
      ) => {
        try {
          return await callback(span);
        } catch (error) {
          if (options.shouldRecordError?.(error)) {
            mocks.setSpanError({ span, error });
          }
          throw error;
        } finally {
          span.end();
        }
      }
    )
  };
});

vi.mock('@fastgpt/service/common/tracing/client', () => ({
  withActiveSpan: mocks.withActiveSpan,
  setSpanError: mocks.setSpanError
}));

import {
  SANDBOX_TRACER_NAME,
  withSandboxSpan
} from '@fastgpt/service/core/ai/sandbox/observability/tracing';

describe('withSandboxSpan', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes tracerName fastgpt.sandbox and low-cardinality attributes', async () => {
    const result = await withSandboxSpan(
      {
        name: 'sandbox.stage.provider_ensure',
        operation: 'provision',
        phase: 'claimed',
        stage: 'provider_ensure'
      },
      async () => 'ok'
    );

    expect(result).toBe('ok');
    expect(mocks.withActiveSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'sandbox.stage.provider_ensure',
        tracerName: SANDBOX_TRACER_NAME,
        attributes: expect.objectContaining({
          'sandbox.operation': 'provision',
          'sandbox.phase': 'claimed',
          'sandbox.stage': 'provider_ensure'
        })
      }),
      expect.any(Function)
    );
    expect(mocks.setSpanError).not.toHaveBeenCalled();
  });

  it('does not record UserError or expected lease/concurrency conflicts as span errors', async () => {
    const ignoredErrors = [
      new UserError(SandboxErrEnum.agentSandboxInitializing),
      new UserError(SandboxErrEnum.agentSandboxLimitReached),
      new RedisLeaseUnavailableError({ key: 'k', label: 'l' }),
      new RedisLeaseWaitTimeoutError({ key: 'k', label: 'l' }),
      new SandboxOperationConflictError('sbx-1'),
      new SandboxLifecycleStateError('provisioning')
    ];

    for (const err of ignoredErrors) {
      await expect(
        withSandboxSpan(
          { name: 'sandbox.lifecycle.provision', operation: 'provision' },
          async () => {
            throw err;
          }
        )
      ).rejects.toBe(err);
    }

    expect(mocks.setSpanError).not.toHaveBeenCalled();
    expect(mocks.span.setAttribute).not.toHaveBeenCalled();
  });

  it('records only sanitized diagnostic message and never passes raw CommandExecutionError or rawBody', async () => {
    const secretCmd = 'echo SUPER_SECRET_CMD_VALUE';
    const cmdErr = new CommandExecutionError(`Command execution failed: ${secretCmd}`, {
      command: secretCmd,
      started: false,
      cause: new SandboxApiException({
        message: 'api failed',
        statusCode: 504,
        rawBody: 'RAW_BODY_SECRET_TOKEN',
        error: {
          code: 'KUBERNETES::POD_READY_TIMEOUT',
          message: 'Pod ready timeout'
        }
      })
    });

    await expect(
      withSandboxSpan(
        { name: 'sandbox.stage.provider_ensure', operation: 'provision', stage: 'provider_ensure' },
        async () => {
          throw cmdErr;
        }
      )
    ).rejects.toBe(cmdErr);

    expect(mocks.span.setAttribute).toHaveBeenCalledWith(
      'sandbox.error_category',
      'pod_ready_timeout'
    );
    expect(mocks.span.setAttribute).toHaveBeenCalledWith('sandbox.upstream_status', '504');
    expect(mocks.setSpanError).toHaveBeenCalledTimes(1);

    const recordedCall = mocks.setSpanError.mock.calls[0][0] as {
      error: Error;
      extraStatus?: { message?: string };
    };
    expect(recordedCall.error).not.toBe(cmdErr);
    expect(recordedCall.error.message).toContain('[504 KUBERNETES::POD_READY_TIMEOUT]');
    expect(JSON.stringify(recordedCall)).not.toContain('SUPER_SECRET_CMD_VALUE');
    expect(JSON.stringify(recordedCall)).not.toContain('RAW_BODY_SECRET_TOKEN');
  });
});
