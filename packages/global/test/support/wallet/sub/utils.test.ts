import { describe, expect, it } from 'vitest';
import { i18nT } from '../../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  subModeMap
} from '../../../../support/wallet/sub/constants';
import type { SubPlanType } from '../../../../support/wallet/sub/type';
import { getRuntimeSubPlansConfig, getSubModeLabel } from '../../../../support/wallet/sub/utils';

describe('getRuntimeSubPlansConfig', () => {
  it.each([undefined, false, true])(
    'keeps custom branding entitlement independent: %s',
    (value) => {
      const source = {
        standard: {
          advanced: { canHideShareBrand: true, maxTeamMember: 50 },
          custom: { canHideShareBrand: value }
        }
      } as SubPlanType;
      expect(getRuntimeSubPlansConfig(source)?.standard?.custom).toMatchObject({
        canHideShareBrand: value === true,
        maxTeamMember: 50
      });
    }
  );

  it('inherits upload limits for zero custom overrides while preserving other zero values', () => {
    const source = {
      standard: {
        advanced: { maxUploadFileSize: 50, maxUploadFileCount: 10, customDomain: 3 },
        custom: { maxUploadFileSize: 0, maxUploadFileCount: 0, customDomain: 0 }
      }
    } as SubPlanType;
    expect(getRuntimeSubPlansConfig(source)?.standard?.custom).toMatchObject({
      maxUploadFileSize: 50,
      maxUploadFileCount: 10,
      customDomain: 0
    });
    expect(source.standard?.custom?.maxUploadFileSize).toBe(0);
  });

  it('returns a complete custom plan inherited from advanced without mutating source config', () => {
    const source = {
      standard: {
        [StandardSubLevelEnum.advanced]: {
          price: 599,
          totalPoints: 25000,
          maxTeamMember: 50,
          maxAppAmount: 200,
          maxDatasetAmount: 100,
          maxDatasetSize: 36000,
          chatHistoryStoreDuration: 360,
          ticketResponseTime: 24
        },
        [StandardSubLevelEnum.custom]: {
          name: 'Custom',
          customFormUrl: 'https://example.com/contact',
          maxTeamMember: 200
        }
      }
    } as SubPlanType;

    const result = getRuntimeSubPlansConfig(source);

    expect(result?.standard?.custom).toMatchObject({
      name: 'Custom',
      customFormUrl: 'https://example.com/contact',
      price: 599,
      maxTeamMember: 200,
      maxAppAmount: 200,
      ticketResponseTime: 24
    });
    expect(source.standard?.custom).toEqual({
      name: 'Custom',
      customFormUrl: 'https://example.com/contact',
      maxTeamMember: 200
    });
  });

  it('keeps source config unchanged when advanced is missing', () => {
    const source = {
      standard: {
        [StandardSubLevelEnum.custom]: { customFormUrl: 'https://example.com/contact' }
      }
    } as SubPlanType;

    expect(getRuntimeSubPlansConfig(source)).toBe(source);
  });

  it('treats legacy null and empty custom values as missing overrides', () => {
    const source = {
      standard: {
        [StandardSubLevelEnum.advanced]: {
          name: 'Advanced',
          price: 599,
          totalPoints: 25000,
          maxTeamMember: 50,
          maxAppAmount: 200,
          maxDatasetAmount: 100,
          maxDatasetSize: 36000,
          chatHistoryStoreDuration: 360,
          priceDescription: 'Advanced price'
        },
        [StandardSubLevelEnum.custom]: {
          name: '',
          maxTeamMember: null,
          priceDescription: null,
          customFormUrl: 'https://example.com/contact'
        }
      }
    };

    const result: ReturnType<typeof getRuntimeSubPlansConfig> = Reflect.apply(
      getRuntimeSubPlansConfig,
      undefined,
      [source]
    );

    expect(result?.standard?.custom).toMatchObject({
      name: 'Advanced',
      maxTeamMember: 50,
      priceDescription: 'Advanced price',
      customFormUrl: 'https://example.com/contact'
    });
  });
});

describe('getSubModeLabel', () => {
  it('returns mapped label for known billing modes and falls back to common:UnKnow', () => {
    expect(getSubModeLabel(SubModeEnum.month)).toBe(subModeMap[SubModeEnum.month].label);
    expect(getSubModeLabel(SubModeEnum.year)).toBe(subModeMap[SubModeEnum.year].label);
    expect(getSubModeLabel(UNKNOWN_ENUM_VALUE)).toBe(i18nT('common:UnKnow'));
  });
});
