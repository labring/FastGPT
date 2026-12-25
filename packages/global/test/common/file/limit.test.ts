import { describe, expect, it } from 'vitest';
import {
  DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB,
  FileUploadLimitsSchema,
  getDatasetMediaUploadLimits,
  getFileUploadLimits
} from '../../../common/file/limit';
import { UpdatePlanBodySchema } from '../../../openapi/admin/wallet/plan/api';
import { StandardSubLevelEnum, SubTypeEnum } from '../../../support/wallet/sub/constants';

describe('getFileUploadLimits', () => {
  const systemLimit = { uploadFileMaxSize: 1000, uploadFileMaxAmount: 1000 };
  const plan = { maxUploadFileSize: 50, maxUploadFileCount: 10 };

  it('resolves size and count independently using team overrides, plan and system', () => {
    expect(
      getFileUploadLimits({
        teamPlan: { maxUploadFileSize: 20, maxUploadFileCount: 0 },
        plan,
        systemLimit
      })
    ).toEqual({ maxUploadFileSize: 20, maxUploadFileCount: 10 });
  });

  it.each([undefined, null, 0])('skips unset team values %s and inherits the plan', (value) => {
    expect(
      getFileUploadLimits({
        teamPlan: { maxUploadFileSize: value, maxUploadFileCount: value },
        plan,
        systemLimit
      })
    ).toEqual({ maxUploadFileSize: 50, maxUploadFileCount: 10 });
  });

  it.each([undefined, null, 0])('inherits the environment when the plan is unset %s', (value) => {
    expect(
      getFileUploadLimits({
        teamPlan: { maxUploadFileSize: 0, maxUploadFileCount: 0 },
        plan: { maxUploadFileSize: value, maxUploadFileCount: value },
        systemLimit
      })
    ).toEqual({ maxUploadFileSize: 1000, maxUploadFileCount: 1000 });
  });

  it('floors legacy fractional sizes and counts and falls back when below 1', () => {
    const resolved = getFileUploadLimits({
      teamPlan: { maxUploadFileSize: 1.5, maxUploadFileCount: 2.5 },
      plan,
      systemLimit
    });
    expect(resolved).toEqual({ maxUploadFileSize: 1, maxUploadFileCount: 2 });
    expect(FileUploadLimitsSchema.parse(resolved)).toEqual(resolved);

    expect(
      getFileUploadLimits({
        teamPlan: { maxUploadFileSize: 0.5, maxUploadFileCount: 0.5 },
        plan,
        systemLimit
      })
    ).toEqual({ maxUploadFileSize: 50, maxUploadFileCount: 10 });
  });

  it('uses default limits when all configuration is missing or zero', () => {
    expect(getFileUploadLimits({})).toEqual({ maxUploadFileSize: 1000, maxUploadFileCount: 1000 });
    expect(
      getFileUploadLimits({ systemLimit: { uploadFileMaxSize: 0, uploadFileMaxAmount: 0 } })
    ).toEqual({ maxUploadFileSize: 1000, maxUploadFileCount: 1000 });
  });
});

describe('UpdatePlanBodySchema upload limits', () => {
  const baseBody = {
    id: 'plan-1',
    type: SubTypeEnum.standard,
    level: StandardSubLevelEnum.basic,
    startTime: '2026-01-01T00:00:00.000Z',
    expiredTime: '2026-12-31T00:00:00.000Z',
    price: 99
  };

  it('accepts integer upload limits and clears empty values', () => {
    expect(
      UpdatePlanBodySchema.parse({
        ...baseBody,
        maxUploadFileSize: 50,
        maxUploadFileCount: 5
      })
    ).toMatchObject({ maxUploadFileSize: 50, maxUploadFileCount: 5 });

    expect(
      UpdatePlanBodySchema.parse({
        ...baseBody,
        maxUploadFileSize: '',
        maxUploadFileCount: ''
      })
    ).toMatchObject({ maxUploadFileSize: undefined, maxUploadFileCount: undefined });
  });

  it.each([{ maxUploadFileSize: 1.5 }, { maxUploadFileCount: 2.5 }])(
    'rejects fractional upload limit %o on admin write',
    (override) => {
      expect(
        UpdatePlanBodySchema.safeParse({
          ...baseBody,
          ...override
        }).success
      ).toBe(false);
    }
  );
});

describe('getDatasetMediaUploadLimits', () => {
  it('returns external-URL mode defaults (10 files, 100 MiB audio, 200 MiB video)', () => {
    expect(getDatasetMediaUploadLimits('audio')).toEqual({
      maxUploadFileCount: 10,
      maxUploadFileSize: 100
    });
    expect(getDatasetMediaUploadLimits('video')).toEqual({
      maxUploadFileCount: 10,
      maxUploadFileSize: 200
    });
  });

  it('caps both audio and video to 50 MiB when inlineBase64 mode is enabled', () => {
    expect(DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB).toBe(50);
    expect(getDatasetMediaUploadLimits('audio', { inlineBase64: true })).toEqual({
      maxUploadFileCount: 10,
      maxUploadFileSize: 50
    });
    expect(getDatasetMediaUploadLimits('video', { inlineBase64: true })).toEqual({
      maxUploadFileCount: 10,
      maxUploadFileSize: 50
    });
  });
});
