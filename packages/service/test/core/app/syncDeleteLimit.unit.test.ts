import { describe, expect, it } from 'vitest';
import { isUserConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { processError } from '@fastgpt/service/common/response';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

describe('SyncDeleteLimitExceededError', () => {
  it('keeps UserConfigError identity and serialized fallback mapped to HTTP 400', () => {
    const error = new SyncDeleteLimitExceededError({
      operation: 'deleteAppsImmediate',
      actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1
    });

    expect(error).toBeInstanceOf(UserConfigError);
    expect(error.name).toBe('UserConfigError');
    expect(isUserConfigError(error)).toBe(true);
    expect(error.message).toContain('deleteAppsImmediate');
    expect(processError({ error })).toMatchObject({ code: 400, httpStatus: 400 });

    const serialized = JSON.parse(JSON.stringify(error));
    expect(serialized).toMatchObject({
      name: 'UserConfigError',
      operation: 'deleteAppsImmediate',
      actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(isUserConfigError(serialized)).toBe(true);
    expect(processError({ error: serialized })).toMatchObject({ code: 400, httpStatus: 400 });
  });
});
