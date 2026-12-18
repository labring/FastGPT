import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  I18nStringSchema,
  PluginStatusEnum,
  PluginStatusSchema,
  PluginTextSchema
} from '@fastgpt/global/core/plugin/type';
import {
  TeamInstalledPluginSchema,
  TeamPluginInstallSourceEnum,
  TeamPluginInstallSourceReadSchema,
  TeamPluginInstallSourceWriteSchema,
  TeamPluginPolicyStatusEnum,
  TeamPluginPolicyStatusReadSchema,
  TeamPluginRegistrySourceEnum,
  TeamPluginRegistrySourceReadSchema
} from '@fastgpt/global/core/plugin/schema/type';
import {
  GetPluginDebugChannelResponseSchema,
  PluginDebugChannelStatusReadSchema
} from '@fastgpt/global/openapi/core/plugin/debug/api';
import {
  GetTeamSystemPluginListQuerySchema,
  TeamPluginInstallStatusReadSchema,
  TeamSystemPluginListItemSchema
} from '@fastgpt/global/openapi/core/plugin/team/tool/api';

describe('plugin I18nStringSchema', () => {
  it('requires Simplified Chinese translations', () => {
    expect(() => I18nStringSchema.parse({ en: 'English' })).toThrow();
  });

  it('accepts English and Simplified Chinese translations without Korean', () => {
    expect(
      I18nStringSchema.parse({
        en: 'English',
        'zh-CN': '简体中文'
      })
    ).toEqual({
      en: 'English',
      'zh-CN': '简体中文'
    });
  });
});

describe('PluginTextSchema', () => {
  it('accepts legacy strings and partial translation objects', () => {
    expect(PluginTextSchema.parse('Legacy text')).toBe('Legacy text');
    expect(PluginTextSchema.parse({ en: 'English' })).toEqual({ en: 'English' });
  });
});

describe('plugin enum boundaries', () => {
  it('keeps PluginStatusSchema strict for known plugin statuses', () => {
    for (const status of Object.values(PluginStatusEnum)) {
      expect(PluginStatusSchema.parse(status)).toBe(status);
    }
    for (const invalid of ['Deprecated', '', null, undefined]) {
      expect(PluginStatusSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('separates TeamInstalledPlugin read fallback from strict write and preserves legacy missing/null status', () => {
    expect(TeamPluginRegistrySourceReadSchema.parse(TeamPluginRegistrySourceEnum.team)).toBe(
      TeamPluginRegistrySourceEnum.team
    );
    expect(TeamPluginRegistrySourceReadSchema.parse('future_registry')).toBeUndefined();
    expect(TeamPluginRegistrySourceReadSchema.parse(null)).toBeUndefined();

    expect(TeamPluginInstallSourceReadSchema.parse(TeamPluginInstallSourceEnum.upload)).toBe(
      TeamPluginInstallSourceEnum.upload
    );
    expect(TeamPluginInstallSourceReadSchema.parse('future_install')).toBeUndefined();
    expect(TeamPluginInstallSourceReadSchema.parse(null)).toBeUndefined();

    expect(TeamPluginInstallSourceWriteSchema.parse(TeamPluginInstallSourceEnum.marketplace)).toBe(
      TeamPluginInstallSourceEnum.marketplace
    );
    expect(TeamPluginInstallSourceWriteSchema.safeParse('future_install').success).toBe(false);

    expect(TeamPluginPolicyStatusReadSchema.parse(TeamPluginPolicyStatusEnum.installed)).toBe(
      TeamPluginPolicyStatusEnum.installed
    );
    expect(TeamPluginPolicyStatusReadSchema.parse('suspended')).toBe(UNKNOWN_ENUM_VALUE);

    // 缺失或 null 的 status 保持 undefined（保留 v4.14.10 installed 布尔兜底）；显式未知 status 降级为 unknown。
    const legacyMissing = TeamInstalledPluginSchema.parse({
      _id: '507f1f77bcf86cd799439011',
      teamId: '507f1f77bcf86cd799439012',
      pluginId: 'weather',
      installed: true
    });
    expect(legacyMissing.status).toBeUndefined();

    const legacyNull = TeamInstalledPluginSchema.parse({
      _id: '507f1f77bcf86cd799439011',
      teamId: '507f1f77bcf86cd799439012',
      pluginId: 'weather',
      status: null,
      installSource: null,
      installed: false
    });
    expect(legacyNull.status).toBeUndefined();
    expect(legacyNull.installSource).toBeUndefined();

    const futureStatus = TeamInstalledPluginSchema.parse({
      _id: '507f1f77bcf86cd799439011',
      teamId: '507f1f77bcf86cd799439012',
      pluginId: 'weather',
      status: 'suspended',
      installSource: 'future_install',
      installed: true
    });
    expect(futureStatus.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(futureStatus.installSource).toBeUndefined();
  });

  it('preserves system/installed/deleted and degrades unknown teamInstallStatus without swallowing system', () => {
    expect(TeamPluginInstallStatusReadSchema.parse('system')).toBe('system');
    expect(TeamPluginInstallStatusReadSchema.parse(TeamPluginPolicyStatusEnum.installed)).toBe(
      TeamPluginPolicyStatusEnum.installed
    );
    expect(TeamPluginInstallStatusReadSchema.parse(TeamPluginPolicyStatusEnum.deleted)).toBe(
      TeamPluginPolicyStatusEnum.deleted
    );
    expect(TeamPluginInstallStatusReadSchema.parse('future_status')).toBe(UNKNOWN_ENUM_VALUE);

    expect(TeamSystemPluginListItemSchema.shape.teamInstallStatus.parse(undefined)).toBeUndefined();
    expect(TeamSystemPluginListItemSchema.shape.teamInstallStatus.parse('system')).toBe('system');
    expect(TeamSystemPluginListItemSchema.shape.teamInstallStatus.parse('future_status')).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(GetTeamSystemPluginListQuerySchema.parse({ source: 'team' }).source).toBe('team');
    expect(GetTeamSystemPluginListQuerySchema.parse({}).source).toBeUndefined();
    expect(GetTeamSystemPluginListQuerySchema.safeParse({ source: 'debug' }).success).toBe(false);
    expect(GetTeamSystemPluginListQuerySchema.safeParse({ source: 'invalid' }).success).toBe(false);
  });

  it('degrades unknown debug channel status to unknown while keeping valid states', () => {
    expect(PluginDebugChannelStatusReadSchema.parse('connected')).toBe('connected');
    expect(PluginDebugChannelStatusReadSchema.parse('reconnecting')).toBe(UNKNOWN_ENUM_VALUE);

    const parsed = GetPluginDebugChannelResponseSchema.parse({
      tmbId: 'tmb_1',
      status: 'reconnecting',
      enabled: true,
      plugins: []
    });
    expect(parsed.status).toBe(UNKNOWN_ENUM_VALUE);
  });
});
