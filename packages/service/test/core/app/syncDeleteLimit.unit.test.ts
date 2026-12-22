import { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { LocaleList, type localeType } from '@fastgpt/global/common/i18n/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isUserConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { createApiI18n } from '@fastgpt/service/common/i18n/request';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

vi.unmock('@fastgpt/service/common/response');
import { jsonRes, processError } from '@fastgpt/service/common/response';

const withI18n = createApiI18n(generatedLoaders);
const expectedDisplayKey = i18nT('common:api_error.sync_delete_limit_exceeded');
const expectedMessages: Record<localeType, string> = {
  en: 'Too many related records to delete in one operation. No changes were made; reduce the deletion scope and try again.',
  'zh-CN': '单次同步删除的关联数据过多，已取消本次删除且未做任何修改，请缩小删除范围后重试。',
  'zh-Hant': '單次同步刪除的關聯資料過多，已取消本次刪除且未做任何修改，請縮小刪除範圍後重試。',
  'ko-KR':
    '한 번에 삭제할 관련 데이터가 너무 많습니다. 변경 없이 삭제가 취소되었으니 삭제 범위를 줄여 다시 시도해 주세요.',
  'tr-TR':
    'Tek seferde silinecek ilgili kayıt sayısı çok fazla. Değişiklik yapılmadan işlem iptal edildi; silme kapsamını daraltıp tekrar deneyin.',
  ar: 'عدد السجلات المرتبطة المراد حذفها دفعة واحدة كبير جدًا. تم إلغاء العملية دون أي تغيير؛ يرجى تقليل نطاق الحذف والمحاولة مرة أخرى.'
};

const createHttpObjects = (headers: Record<string, string> = {}) => {
  const req = { headers } as NodeApiRequest;
  const baseRes = new ServerResponse(req);
  vi.spyOn(baseRes, 'write').mockReturnValue(true);
  vi.spyOn(baseRes, 'setHeader').mockReturnThis();
  vi.spyOn(baseRes, 'getHeader').mockReturnValue(undefined);
  const res: NodeApiResponse = Object.assign(baseRes, {
    status: vi.fn<NodeApiResponse['status']>().mockReturnThis(),
    json: vi.fn<NodeApiResponse['json']>()
  });
  return { req, res };
};

describe('SyncDeleteLimitExceededError', () => {
  it('keeps UserConfigError identity, static displayMessage, and 400 fallback after serialization', () => {
    const error = new SyncDeleteLimitExceededError({
      operation: 'deleteAppsImmediate',
      actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1
    });

    expect(error).toBeInstanceOf(UserConfigError);
    expect(error.name).toBe('UserConfigError');
    expect(isUserConfigError(error)).toBe(true);
    expect(error.message).toContain('deleteAppsImmediate');
    expect(error.displayMessage).toBe(expectedDisplayKey);
    expect(processError({ error })).toMatchObject({
      code: 400,
      httpStatus: 400,
      message: expectedDisplayKey
    });

    const serialized = JSON.parse(JSON.stringify(error));
    expect(serialized).toMatchObject({
      name: 'UserConfigError',
      displayMessage: expectedDisplayKey,
      operation: 'deleteAppsImmediate',
      actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(isUserConfigError(serialized)).toBe(true);
    expect(processError({ error: serialized })).toMatchObject({
      code: 400,
      httpStatus: 400,
      message: expectedDisplayKey
    });
  });

  it.each(LocaleList)(
    'maps to real HTTP 400 with translated display message via jsonRes for %s',
    async (locale) => {
      const http = createHttpObjects({ cookie: `NEXT_LOCALE=${locale}` });
      const error = new SyncDeleteLimitExceededError({
        operation: 'deleteAppsImmediate',
        actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1
      });

      await withI18n(http, () => {
        jsonRes(http.res, { code: 500, error });
      });

      expect(http.res.status).toHaveBeenCalledWith(400);
      const payload = vi.mocked(http.res.json).mock.calls.at(-1)?.[0] as {
        code: number;
        message: string;
      };
      expect(payload.code).toBe(400);
      expect(payload.message).toBe(expectedMessages[locale]);
      expect(payload.message).not.toContain('deleteAppsImmediate');
      expect(payload.message).not.toBe(expectedDisplayKey);
    }
  );
});
