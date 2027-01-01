import { describe, expect, it } from 'vitest';
import {
  getErrorMessage,
  getErrText,
  isExpectedBusinessError,
  isNonRetryableBusinessError,
  isServerConfigError,
  isUserConfigError,
  ServerConfigError,
  ToastHandledError,
  UserError,
  UserConfigError
} from '@fastgpt/global/common/error/utils';
import { ERROR_ENUM, ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';

describe('getErrText', () => {
  it('maps the moderation uninstall refusal string to the admin i18n key', () => {
    expect(getErrText('Disable the moderation plugin before deleting it')).toBe(
      'admin:moderation.disable_before_delete'
    );
    expect(ERROR_RESPONSE[PluginErrEnum.disableModerationBeforeDelete].httpStatus).toBe(400);
  });
  it('maps the model domain error code to the user-facing message', () => {
    expect(getErrText(ModelErrEnum.unExist)).toBe(ERROR_RESPONSE[ModelErrEnum.unExist].message);
    expect(getErrText(ModelErrEnum.unExist)).toBe('common:model_delisted');
    expect(getErrText(ModelErrEnum.probeTaskRunning)).toBe(
      ERROR_RESPONSE[ModelErrEnum.probeTaskRunning].message
    );
    expect(getErrText(ModelErrEnum.probeTaskRunning)).toBe('common:model_probe_task_running');
  });
  it('preserves the machine code while exposing and sanitizing a specific model message', () => {
    const error = new UserError(ModelErrEnum.unExist, 'Model is disabled: GPT-5');
    expect(error.message).toBe(ModelErrEnum.unExist);
    expect(getErrText(error)).toBe('Model is disabled: GPT-5');
    expect(
      getErrText(
        new UserError(ModelErrEnum.unExist, 'Model type mismatch: https://private.example/model')
      )
    ).toBe('Model type mismatch: https://xxx');
  });

  it('should return mapped message for error enum', () => {
    const result = getErrText(ERROR_ENUM.unAuthorization);

    expect(result).toBe(ERROR_RESPONSE[ERROR_ENUM.unAuthorization].message);
  });

  it('should prefer response.data.message over other fields', () => {
    const err = {
      response: {
        data: {
          message: 'primary message',
          msg: 'fallback data msg'
        },
        message: 'response message',
        msg: 'response msg'
      },
      message: 'base message',
      msg: 'base msg'
    };

    expect(getErrText(err)).toBe('primary message');
  });

  it('should return first axios error message', () => {
    const err = {
      errors: [{ message: 'first axios error' }, { message: 'second axios error' }]
    };

    expect(getErrText(err)).toBe('first axios error');
  });

  it('should fall back to default value', () => {
    expect(getErrText(undefined, 'default message')).toBe('default message');
  });

  it('should mask sensitive text in message', () => {
    const err = {
      message: 'https://example.com/secret ns-abc-123'
    };

    expect(getErrText(err)).toBe('https://xxx xxx');
  });

  it('should parse errorText field', () => {
    const err = {
      errorText: 'Sandbox is not configured'
    };
    expect(getErrText(err)).toBe('Sandbox is not configured');
  });

  it('should use localized reason when locale is provided', () => {
    const err = {
      response: {
        data: {
          error: {
            message: 'English message',
            reason: {
              en: 'English reason',
              'zh-CN': '中文原因'
            }
          }
        }
      }
    };

    expect(getErrText(err, { lang: 'zh-CN' })).toBe('中文原因');
  });

  it('should keep existing nested object behavior when locale is not provided', () => {
    const err = {
      response: {
        data: {
          error: {
            message: 'English message',
            reason: {
              en: 'English reason',
              'zh-CN': '中文原因'
            }
          }
        }
      }
    };

    expect(getErrText(err)).toBe('');
  });
});

describe('UserError', () => {
  it('should set name to UserError', () => {
    const err = new UserError('boom');

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('UserError');
    expect(err.message).toBe('boom');
  });
});

describe('UserConfigError', () => {
  it('uses the same constructor parameters and inherits UserError', () => {
    const cause = new Error('upstream rejected the key');
    const error = new UserConfigError('invalid key', '请检查密钥', { cause });

    expect(error).toBeInstanceOf(UserConfigError);
    expect(error).toBeInstanceOf(UserError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: 'UserConfigError',
      message: 'invalid key',
      displayMessage: '请检查密钥',
      cause
    });
    expect(error.cause).toBe(cause);

    expect(getErrText(error)).toBe('请检查密钥');
  });

  it('accepts a message without extra configuration arguments', () => {
    const error = new UserConfigError('MCP tool set is missing');

    expect(error.name).toBe('UserConfigError');
    expect(error.message).toBe('MCP tool set is missing');
    expect(error.displayMessage).toBeUndefined();
    expect(error.cause).toBeUndefined();
  });
});

describe('isUserConfigError', () => {
  it('recognizes the class identity before and after serialization', () => {
    const error = new UserConfigError('invalid key');

    expect(isUserConfigError(error)).toBe(true);
    expect(isUserConfigError(JSON.parse(JSON.stringify(error)))).toBe(true);
    expect(isUserConfigError({ name: 'UserConfigError' })).toBe(true);
  });

  it.each([
    new UserError('ordinary business error'),
    new Error('system error'),
    new Error('internal wrapper', { cause: new UserConfigError('invalid key') }),
    { name: 'UserError' },
    null,
    undefined,
    'config',
    1
  ])(
    'does not classify ordinary business errors or invalid values as config errors: %j',
    (error) => {
      expect(isUserConfigError(error)).toBe(false);
    }
  );
});

describe('ServerConfigError & isServerConfigError', () => {
  it('inherits UserError, preserves displayMessage, and rejects spoofed plain objects', () => {
    const error = new ServerConfigError(ModelErrEnum.unExist, 'Model is disabled: Default LLM');

    expect(error).toBeInstanceOf(ServerConfigError);
    expect(error).toBeInstanceOf(UserError);
    expect(error.name).toBe('ServerConfigError');
    expect(error.message).toBe(ModelErrEnum.unExist);
    expect(getErrText(error)).toBe('Model is disabled: Default LLM');
    expect(isServerConfigError(error)).toBe(true);

    expect(isServerConfigError(new UserError(ModelErrEnum.unExist))).toBe(false);
    expect(isServerConfigError({ name: 'ServerConfigError' })).toBe(false);
    expect(
      isServerConfigError(Object.assign(new Error('boom'), { name: 'ServerConfigError' }))
    ).toBe(false);
  });
});

describe('isExpectedBusinessError', () => {
  it.each([
    new UserError('链接超出使用限制'),
    new UserError('每个团队，每 30 分钟仅可导出一次。'),
    new UserError('The current file extension is "xml".'),
    new UserError(TeamErrEnum.aiPointsNotEnough),
    new UserConfigError('invalid key'),
    new UserConfigError(CommonErrEnum.pdfParseFailed),
    { name: 'UserError', message: 'cross-bundle error' },
    TeamErrEnum.aiPointsNotEnough,
    TeamErrEnum.datasetSizeNotEnough,
    new Error(TeamErrEnum.aiPointsNotEnough),
    {
      statusText: TeamErrEnum.aiPointsNotEnough,
      code: ERROR_RESPONSE[TeamErrEnum.aiPointsNotEnough].code
    }
  ])('classifies expected business/user errors as true: %j', (error) => {
    expect(isExpectedBusinessError(error)).toBe(true);
  });

  it.each([
    new ServerConfigError(ModelErrEnum.unExist, 'Model is disabled'),
    new UserError(CommonErrEnum.pdfParseFailed),
    { name: 'UserError', message: CommonErrEnum.pdfParseFailed },
    new UserError(OutLinkErrEnum.mcpWorkflowFailed),
    new Error('unexpected runtime failure'),
    OutLinkErrEnum.mcpWorkflowFailed,
    new Error(OutLinkErrEnum.mcpWorkflowFailed),
    'unregistered plain error',
    null,
    undefined
  ])('keeps server config and unexpected/5xx errors as false: %j', (error) => {
    expect(isExpectedBusinessError(error)).toBe(false);
  });
});

describe('isNonRetryableBusinessError', () => {
  it.each([
    new UserError(
      'The current file extension is "json". Only the following file types are supported.'
    ),
    new UserError('Invalid dataset import headers'),
    { name: 'UserError', message: 'cross-bundle deterministic error' },
    new UserConfigError('invalid key'),
    new UserConfigError(CommonErrEnum.pdfParseFailed),
    new UserError(CommonErrEnum.unsupportedParseFileType),
    new UserError(CommonErrEnum.pdfEncrypted),
    new UserError(CommonErrEnum.invalidParseFile),
    DatasetErrEnum.unAuthDatasetFile,
    TeamErrEnum.datasetSizeNotEnough,
    {
      statusText: CommonErrEnum.pdfCorrupted,
      code: ERROR_RESPONSE[CommonErrEnum.pdfCorrupted].code
    },
    // 错码但 message 命中登记项时不得采信 retryable: true
    {
      statusText: CommonErrEnum.pdfEncrypted,
      code: 500,
      message: CommonErrEnum.pdfEncrypted,
      retryable: true
    },
    {
      name: 'UserError',
      message: CommonErrEnum.pdfEncrypted,
      retryable: true
    },
    {
      name: 'ModelRequestError',
      message: ModelErrEnum.rateLimited,
      retryable: false
    },
    {
      statusText: ERROR_ENUM.tooManyRequest,
      code: ERROR_RESPONSE[ERROR_ENUM.tooManyRequest].code,
      retryable: false
    }
  ])('classifies deterministic 4xx/UserError business errors as non-retryable: %j', (error) => {
    expect(isNonRetryableBusinessError(error)).toBe(true);
  });

  it.each([
    new ServerConfigError(ModelErrEnum.unExist, 'Model is disabled'),
    new ServerConfigError('Instance config missing'),
    ModelErrEnum.rateLimited,
    new Error(ModelErrEnum.rateLimited),
    new UserError(ModelErrEnum.rateLimited),
    { name: 'UserError', message: ModelErrEnum.rateLimited },
    ERROR_ENUM.tooManyRequest,
    ERROR_ENUM.uploadFileIntervalLimit,
    {
      statusText: ModelErrEnum.rateLimited,
      code: ERROR_RESPONSE[ModelErrEnum.rateLimited].code
    },
    {
      statusText: CommonErrEnum.pdfEncrypted,
      code: ERROR_RESPONSE[CommonErrEnum.pdfEncrypted].code,
      retryable: true
    },
    // 错码但 message 命中 429 时不得采信未校验的 retryable: false
    {
      statusText: ModelErrEnum.rateLimited,
      code: 500,
      message: ModelErrEnum.rateLimited,
      retryable: false
    },
    {
      name: 'ModelRequestError',
      message: ModelErrEnum.invalidRequest,
      retryable: true
    },
    {
      name: 'EmbeddingRequestError',
      message: ModelErrEnum.invalidRequest,
      retryable: true
    },
    {
      statusText: ModelErrEnum.invalidRequest,
      code: ERROR_RESPONSE[ModelErrEnum.invalidRequest].code,
      message: 'translated retryable rpc error',
      retryable: true
    },
    new UserError(CommonErrEnum.pdfParseFailed),
    new UserError(CommonErrEnum.officeConversionFailed),
    new UserError(OutLinkErrEnum.mcpWorkflowFailed),
    new Error('ECONNRESET'),
    'unregistered plain error',
    null,
    undefined
  ])('keeps rate-limit/retryable/server-config/5xx/unknown errors retryable: %j', (error) => {
    expect(isNonRetryableBusinessError(error)).toBe(false);
  });
});

describe('ToastHandledError', () => {
  it('should set name to ToastHandledError', () => {
    const err = new ToastHandledError('handled');

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ToastHandledError');
    expect(err.message).toBe('handled');
  });
});

describe('getErrorMessage', () => {
  it.each([
    { error: 'original error', expected: 'original error' },
    {
      error: {
        response: {
          data: { message: 'provider message', msg: 'fallback' },
          statusText: 'Forbidden'
        },
        message: 'transport error'
      },
      expected: 'provider message'
    },
    { error: { response: { data: { msg: '飞书具体原因' } } }, expected: '飞书具体原因' },
    { error: { response: { data: { errmsg: '钉钉具体原因' } } }, expected: '钉钉具体原因' },
    {
      error: { response: { data: { error: { message: 'nested reason' }, message: 'generic' } } },
      expected: 'nested reason'
    },
    { error: { response: { data: { error: { msg: 'nested msg' } } } }, expected: 'nested msg' },
    { error: { response: { data: { error: 'string error' } } }, expected: 'string error' },
    { error: { response: { data: 'text response' } }, expected: 'text response' },
    { error: { error: { message: 'nested message' } }, expected: 'nested message' },
    { error: { error: { msg: 'nested msg' } }, expected: 'nested msg' },
    { error: new Error('exception message'), expected: 'exception message' },
    { error: { msg: 'business msg' }, expected: 'business msg' },
    { error: { errmsg: 'business errmsg' }, expected: 'business errmsg' },
    { error: { error: 'error string' }, expected: 'error string' },
    { error: { data: 'legacy data' }, expected: 'legacy data' },
    { error: { response: { statusText: 'Bad Gateway' } }, expected: 'Bad Gateway' }
  ])('提取文本协议并优先保留具体原因：$expected', ({ error, expected }) => {
    expect(getErrorMessage(error)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    123,
    {},
    { message: {}, msg: 123 },
    { message: '  ', response: { data: {} } },
    { displayMessage: 'override', errorText: 'override' }
  ])('空值、非文本和显示覆盖字段 %j 使用调用方兜底', (error) => {
    expect(getErrorMessage(error, 'fallback')).toBe('fallback');
  });
  it('默认兜底为空字符串', () => expect(getErrorMessage({})).toBe(''));
});
