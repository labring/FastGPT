import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { dispatchCodeSandbox } from '@fastgpt/service/core/workflow/dispatch/tools/codeSandbox';
import { codeSandbox } from '@fastgpt/service/thirdProvider/codeSandbox';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';

let previousConfig: ReturnType<typeof getTestInstanceConfig>['subservice']['codeSandbox'];
beforeEach(() => {
  previousConfig = getTestInstanceConfig().subservice.codeSandbox;
  getTestInstanceConfig().subservice.codeSandbox = {
    enabled: true,
    url: 'http://sandbox.test',
    token: 'test-token'
  };
});
afterEach(() => {
  getTestInstanceConfig().subservice.codeSandbox = previousConfig;
  vi.restoreAllMocks();
});

describe('dispatchCodeSandbox', () => {
  it('rejects a disabled configuration before invoking the sandbox', async () => {
    getTestInstanceConfig().subservice.codeSandbox.enabled = false;
    const run = vi.spyOn(codeSandbox, 'runCode');
    const result = await dispatchCodeSandbox({
      params: { codeType: 'javascript', code: 'return {}', [NodeInputKeyEnum.addInputParam]: {} }
    } as Parameters<typeof dispatchCodeSandbox>[0]);
    expect(result.error).toMatchObject({
      error: 'Code sandbox service is not configured or disabled'
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('returns custom outputs and rawResponse without losing falsy values', async () => {
    const codeReturn = { zero: 0, flag: false, empty: '', nested: { items: [1, 2] } };
    vi.spyOn(codeSandbox, 'runCode').mockResolvedValueOnce({ codeReturn, log: '' });
    const result = await dispatchCodeSandbox({
      params: { codeType: 'javascript', code: 'return {}', [NodeInputKeyEnum.addInputParam]: {} }
    } as Parameters<typeof dispatchCodeSandbox>[0]);
    expect(result.data).toEqual({ [NodeOutputKeyEnum.rawResponse]: codeReturn, ...codeReturn });
    expect(Object.hasOwn(result, 'rawError')).toBe(false);
  });

  it('omits customOutputs when codeReturn is not a plain object', async () => {
    vi.spyOn(codeSandbox, 'runCode').mockResolvedValueOnce({ codeReturn: false, log: '' });
    const result = await dispatchCodeSandbox({
      params: {
        codeType: 'javascript',
        code: 'return false',
        [NodeInputKeyEnum.addInputParam]: {}
      }
    } as Parameters<typeof dispatchCodeSandbox>[0]);

    expect(result.data).toEqual({ [NodeOutputKeyEnum.rawResponse]: false });
    expect(result.toolResponse).toBe(false);
    expect(result.responseData).toEqual({ customInputs: {}, codeLog: '' });
    expect(result.responseData).not.toHaveProperty('customOutputs');
  });

  it('keeps the sandbox exception and publishes legacy error outputs through data', async () => {
    const error = Object.assign(
      new Error('sandbox failed', { cause: new Error('private transport details') }),
      {
        error: 'raw error must not overwrite data.error',
        privateErrorField: 'must not reach downstream'
      }
    );
    vi.spyOn(codeSandbox, 'runCode').mockRejectedValueOnce(error);

    const result = await dispatchCodeSandbox({
      params: {
        [NodeInputKeyEnum.codeType]: 'javascript',
        [NodeInputKeyEnum.code]: 'throw new Error("failed")',
        [NodeInputKeyEnum.addInputParam]: {}
      }
    } as Parameters<typeof dispatchCodeSandbox>[0]);

    expect(result.rawError).toBe(error);
    expect(result.error).toEqual({ system_error_text: 'sandbox failed', error: 'sandbox failed' });
    expect(result.toolResponse).toEqual({ error: 'sandbox failed' });
    expect(result.responseData).toMatchObject({ errorText: 'sandbox failed' });
    expect(JSON.stringify(result.responseData)).not.toContain('private transport details');
  });
});
