import { describe, expect, it } from 'vitest';
import { SandboxApiException, SandboxReadyTimeoutException } from '@alibaba-group/opensandbox';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  CommandExecutionError,
  ConnectionError,
  SandboxNotFoundError,
  SandboxOutcomeUnknownError,
  SandboxStateError,
  toSafeSandboxErrorLog
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { VolumeManagerError } from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { extractSandboxErrorDiagnostic } from '@fastgpt/service/core/ai/sandbox/observability/diagnostic';

describe('extractSandboxErrorDiagnostic', () => {
  it('extracts 504 KUBERNETES::POD_READY_TIMEOUT from ConnectionError cause chain without leaking rawBody', () => {
    const apiErr = new SandboxApiException({
      message: 'Gateway Timeout',
      statusCode: 504,
      rawBody:
        '{"code":"KUBERNETES::POD_READY_TIMEOUT","message":"Pod did not become ready within 120s","secret":"raw-body-should-never-appear","token":"tok-123456"}',
      error: {
        code: 'KUBERNETES::POD_READY_TIMEOUT',
        message: 'Pod did not become ready within 120s'
      }
    });
    const wrapped = new ConnectionError('Failed to create sandbox', {
      endpoint: 'http://opensandbox.internal',
      cause: apiErr
    });

    const diag = extractSandboxErrorDiagnostic(wrapped, { stage: 'provider_ensure' });

    expect(diag).toMatchObject({
      errorCategory: 'pod_ready_timeout',
      upstreamStatus: 504,
      upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
      shouldIgnoreEvent: false
    });
    expect(diag.message).toContain('[504 KUBERNETES::POD_READY_TIMEOUT]');
    expect(diag.message).toContain('Pod did not become ready within 120s');
    expect(diag.message).toContain('Failed to create sandbox');
    expect(diag.message).not.toContain('raw-body-should-never-appear');
    expect(diag.message).not.toContain('tok-123456');
  });

  it('classifies SandboxReadyTimeoutException and omits rawBody when SDK sets message equal to rawBody', () => {
    const readyTimeout = new SandboxReadyTimeoutException({
      message: 'Sandbox readiness check timed out'
    });
    expect(extractSandboxErrorDiagnostic(readyTimeout)).toMatchObject({
      errorCategory: 'pod_ready_timeout',
      shouldIgnoreEvent: false
    });

    const htmlRawBody = '<html>502 Bad Gateway internal-secret-host</html>';
    const rawApiErr = new SandboxApiException({
      message: htmlRawBody,
      statusCode: 502,
      rawBody: htmlRawBody
    });
    const diag = extractSandboxErrorDiagnostic(rawApiErr);
    expect(diag).toMatchObject({
      errorCategory: 'provider_5xx',
      upstreamStatus: 502
    });
    expect(diag.message).not.toContain('internal-secret-host');
    expect(diag.message).toContain('[502');

    // OpenSandbox 1.3.0 422 对象 rawBody（无 message 字段、含 detail[].input）及带空白 JSON 字符串均不得泄露原文
    const objectBody = { detail: [{ loc: ['body', 'env'], input: 'secret-user-input-422' }] };
    const serializedObjectBody = JSON.stringify(objectBody);
    const obj422Err = new SandboxApiException({
      message: serializedObjectBody,
      statusCode: 422,
      rawBody: objectBody,
      error: { code: 'UNEXPECTED_RESPONSE', message: serializedObjectBody }
    });
    const obj422Diag = extractSandboxErrorDiagnostic(obj422Err);
    expect(obj422Diag).toMatchObject({
      errorCategory: 'provider_4xx',
      upstreamStatus: 422,
      upstreamCode: 'UNEXPECTED_RESPONSE'
    });
    expect(obj422Diag.message).toBe('[422 UNEXPECTED_RESPONSE]');
    expect(obj422Diag.message).not.toContain('secret-user-input-422');
    expect(toSafeSandboxErrorLog(obj422Err).reason).toBe('[422 UNEXPECTED_RESPONSE]');
    expect(toSafeSandboxErrorLog(obj422Err).reason).not.toContain('secret-user-input-422');

    const paddedJsonBody = '  \n { "detail": [{"input": "whitespace-secret-422"}] } \n ';
    const padded422Err = new SandboxApiException({
      message: '{"detail":[{"input":"whitespace-secret-422"}]}',
      statusCode: 422,
      rawBody: paddedJsonBody,
      error: {
        code: 'UNEXPECTED_RESPONSE',
        message: '{"detail":[{"input":"whitespace-secret-422"}]}'
      }
    });
    expect(extractSandboxErrorDiagnostic(padded422Err).message).toBe('[422 UNEXPECTED_RESPONSE]');
    expect(toSafeSandboxErrorLog(padded422Err).reason).not.toContain('whitespace-secret-422');
  });

  it('classifies VolumeManagerError and volume/archive stages accurately', () => {
    const vm503 = new VolumeManagerError('volume-manager error: 503 pvc quota exceeded', {
      statusCode: 503
    });
    expect(extractSandboxErrorDiagnostic(vm503)).toMatchObject({
      errorCategory: 'volume_error',
      upstreamStatus: 503,
      shouldIgnoreEvent: false
    });

    const vmTransport = new VolumeManagerError('volume-manager error: fetch failed', {
      cause: new TypeError('fetch failed')
    });
    const vmTransportDiag = extractSandboxErrorDiagnostic(vmTransport);
    expect(vmTransportDiag.errorCategory).toBe('volume_error');
    expect(vmTransportDiag.upstreamStatus).toBeUndefined();
    expect(vmTransportDiag.message).toBe('volume-manager error: fetch failed');

    expect(
      extractSandboxErrorDiagnostic(new Error('volume op timed out'), { stage: 'ensure_volume' })
        .errorCategory
    ).toBe('volume_error');
    expect(
      extractSandboxErrorDiagnostic(new Error('pvc resize timed out'), { stage: 'pvc_resize' })
        .errorCategory
    ).toBe('volume_error');
    expect(
      extractSandboxErrorDiagnostic(new Error('s3 multipart upload failed'), {
        stage: 'archive_upload'
      }).errorCategory
    ).toBe('archive_error');
    expect(
      extractSandboxErrorDiagnostic(new Error('tar.zst stream interrupted'), {
        stage: 'archive_restore'
      }).errorCategory
    ).toBe('archive_error');
  });

  it('enforces classification priority: disk_full > pod_ready_timeout > container_unavailable > stage > provider > unknown', () => {
    const enospc = Object.assign(new Error('write failed: No space left on device'), {
      code: 'ENOSPC'
    });
    expect(extractSandboxErrorDiagnostic(enospc, { stage: 'archive_restore' }).errorCategory).toBe(
      'disk_full'
    );

    const notFound = new SandboxNotFoundError('container gone');
    expect(
      extractSandboxErrorDiagnostic(notFound, { stage: 'archive_restore' }).errorCategory
    ).toBe('container_unavailable');

    const stateErr = new SandboxStateError('workspace unhealthy', { currentState: 'Error' });
    expect(extractSandboxErrorDiagnostic(stateErr).errorCategory).toBe('container_unavailable');

    const fileNotFound = new SandboxApiException({
      message: 'file missing',
      statusCode: 404,
      error: { code: 'FILE_NOT_FOUND', message: 'file missing' }
    });
    expect(extractSandboxErrorDiagnostic(fileNotFound)).toMatchObject({
      errorCategory: 'provider_4xx',
      upstreamStatus: 404,
      upstreamCode: 'FILE_NOT_FOUND'
    });

    const transportErr = new ConnectionError('Failed to connect to sandbox', {
      cause: new TypeError('fetch failed')
    });
    expect(extractSandboxErrorDiagnostic(transportErr).errorCategory).toBe('provider_transport');

    expect(extractSandboxErrorDiagnostic(new Error('something unexpected')).errorCategory).toBe(
      'unknown'
    );
  });

  it('strips CommandExecutionError command and masks secrets in diagnostic message', () => {
    const secretCmd =
      'export API_TOKEN=my-top-secret-token && curl -H "Bearer secret-jwt" http://x';
    const cmdErr = new CommandExecutionError(`Command execution failed: ${secretCmd}`, {
      command: secretCmd,
      started: true,
      cause: new TypeError('fetch failed with Bearer secret-jwt and my-api-key-9999')
    });
    const unknownOutcome = new SandboxOutcomeUnknownError('unknown', { cause: cmdErr });

    for (const err of [cmdErr, unknownOutcome]) {
      const diag = extractSandboxErrorDiagnostic(err, {
        secrets: ['my-api-key-9999']
      });
      expect(diag.message).not.toContain('my-top-secret-token');
      expect(diag.message).not.toContain('export API_TOKEN');
      expect(diag.message).not.toContain('secret-jwt');
      expect(diag.message).not.toContain('my-api-key-9999');
      expect(diag.message).toContain('Bearer ***');
      expect(diag.message).toContain('***');
    }

    const bareCmdErr = new CommandExecutionError(`Command execution failed: ${secretCmd}`, {
      command: secretCmd
    });
    const bareDiag = extractSandboxErrorDiagnostic(bareCmdErr);
    expect(bareDiag.message).toBe('Command execution failed');
    expect(bareDiag.message).not.toContain('my-top-secret-token');
  });

  it('maps SandboxErrEnum 511000-511005 UserErrors accurately and ignores 511000 & non-sandbox UserErrors', () => {
    expect(
      extractSandboxErrorDiagnostic(new UserError(SandboxErrEnum.agentSandboxPermissionDenied))
    ).toMatchObject({
      shouldIgnoreEvent: true
    });

    expect(
      extractSandboxErrorDiagnostic(new UserError(SandboxErrEnum.agentSandboxInitializing))
    ).toMatchObject({
      errorCategory: 'lease_conflict',
      shouldIgnoreEvent: false
    });

    expect(
      extractSandboxErrorDiagnostic(new UserError(SandboxErrEnum.agentSandboxLimitReached))
    ).toMatchObject({
      errorCategory: 'quota_exceeded',
      shouldIgnoreEvent: false
    });

    expect(
      extractSandboxErrorDiagnostic(new UserError(SandboxErrEnum.agentSandboxTeamLimitReached))
    ).toMatchObject({
      errorCategory: 'quota_exceeded',
      shouldIgnoreEvent: false
    });

    expect(
      extractSandboxErrorDiagnostic(new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded))
    ).toMatchObject({
      errorCategory: 'disk_full',
      shouldIgnoreEvent: false
    });

    expect(extractSandboxErrorDiagnostic(new UserError(SkillErrEnum.archiveEmpty))).toMatchObject({
      shouldIgnoreEvent: true
    });
  });

  it('safely handles cyclic cause chains', () => {
    const a = new Error('cycle A') as Error & { cause?: unknown };
    const b = new Error('cycle B', { cause: a });
    a.cause = b;

    const diag = extractSandboxErrorDiagnostic(a);
    expect(diag.errorCategory).toBe('unknown');
    expect(diag.message).toBe('cycle A: cycle B');
  });
});
