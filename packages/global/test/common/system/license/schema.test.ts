import { describe, expect, it } from 'vitest';
import {
  LicensePayloadSchema,
  LicenseSchemaVersionSchema,
  LicenseTypeSchema,
  RuntimeLicenseDataSchema,
  StrictLicensePayloadSchema
} from '@fastgpt/global/common/system/license/schema';
import { SystemInstanceConfigSchema } from '@fastgpt/global/common/system/config/schema';

const validPayload = {
  schemaVersion: 2 as const,
  licenseType: 'official' as const,
  company: 'FastGPT',
  startTime: '2026-01-01T00:00:00.000Z',
  expiredTime: '2027-01-01T00:00:00.000Z',
  limits: { maxUsers: 0, maxApps: 0, maxDatasets: 0 },
  functions: {
    sso: true,
    pay: true,
    eval: true,
    datasetEnhance: true,
    assistantGenerate: true,
    portal: true,
    sandboxSkills: true
  }
};

describe('license enum contracts', () => {
  it('enforces strict schemaVersion and licenseType across issuing and runtime schemas', () => {
    expect(LicenseSchemaVersionSchema.parse(1)).toBe(1);
    expect(LicenseSchemaVersionSchema.parse(2)).toBe(2);
    for (const invalid of [0, 3, '1', '2', 'v2', null, undefined]) {
      expect(LicenseSchemaVersionSchema.safeParse(invalid).success).toBe(false);
    }

    expect(LicenseTypeSchema.parse('trial')).toBe('trial');
    expect(LicenseTypeSchema.parse('official')).toBe('official');
    for (const invalid of ['unknown', 'enterprise', '', null, undefined]) {
      expect(LicenseTypeSchema.safeParse(invalid).success).toBe(false);
    }

    expect(StrictLicensePayloadSchema.parse(validPayload).licenseType).toBe('official');
    expect(
      StrictLicensePayloadSchema.safeParse({ ...validPayload, licenseType: 'enterprise' }).success
    ).toBe(false);
    expect(RuntimeLicenseDataSchema.safeParse({ ...validPayload, schemaVersion: 3 }).success).toBe(
      false
    );
    expect(
      LicensePayloadSchema.parse({ ...validPayload, schemaVersion: undefined }).schemaVersion
    ).toBe(2);
  });

  it('revokes invalid runtime license cache at outer config boundary without breaking other domains', () => {
    const parsed = SystemInstanceConfigSchema.parse({
      site: { name: 'Custom FastGPT' },
      license: {
        license: 'raw-ciphertext',
        data: { ...validPayload, licenseType: 'future_tier' }
      }
    });
    expect(parsed.site.name).toBe('Custom FastGPT');
    expect(parsed.license.license).toBe('raw-ciphertext');
    expect(parsed.license.data).toBeUndefined();
  });
});
