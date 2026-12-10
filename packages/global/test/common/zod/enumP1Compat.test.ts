import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AuthConfigSchema } from '@fastgpt/global/common/system/config/schemas/auth';
import {
  parseDomainOverrides,
  resolveDomainEffectiveConfig
} from '@fastgpt/global/common/system/config/schema';
import {
  SystemMigrationProgressInputSchema,
  SystemMigrationStatusSchema
} from '@fastgpt/global/migration/schema';
import {
  ModerationActionWriteSchema,
  ModerationRecordSchema,
  ModerationStageWriteSchema,
  ModerationVerdictWriteSchema,
  NodeModerationRecordSchema,
  SystemModerationPolicySchema
} from '@fastgpt/global/core/plugin/moderation/type';
import { GetModerationRecordsBodySchema } from '@fastgpt/global/openapi/core/plugin/admin/moderation/api';
import { UsageListItemSchema } from '@fastgpt/global/openapi/support/wallet/usage/api';
import {
  InvoiceRecordSchema,
  InvoiceSubmitBodySchema,
  UnInvoiceListItemSchema
} from '@fastgpt/global/openapi/support/wallet/bill/invoice/api';
import { InvoiceStatusEnum } from '@fastgpt/global/support/wallet/bill/invoice/constants';
import { TeamListItemSchema } from '@fastgpt/global/openapi/support/user/team/api';
import { OpenApiTagTypeSchema } from '@fastgpt/global/openapi/support/openapi/tag';
import { ListCollectionV2BodySchema } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { SearchDatasetBodySchema } from '@fastgpt/global/openapi/core/dataset/search/api';

describe('P1 Zod enum fallback & strict write boundary compatibility', () => {
  it('system instance config falls back on auth teamMode while rejecting invalid strict storage/provider overrides', () => {
    expect(AuthConfigSchema.parse({ teamMode: 'legacy_mode' }).teamMode).toBe('single');
    expect(
      resolveDomainEffectiveConfig({
        domain: 'storage',
        overrides: { downloadMode: 'legacy_mode' },
        options: { strict: false }
      }).downloadMode
    ).toBe('legacy_mode');

    expect(() =>
      parseDomainOverrides({ domain: 'storage', overrides: { downloadMode: 'legacy_mode' } })
    ).toThrow();
    expect(() =>
      parseDomainOverrides({
        domain: 'providers',
        overrides: { documentParse: { provider: 'legacy_parser' } }
      })
    ).toThrow();
  });

  it('system migration status degrades unknown read values while rejecting unknown write progress', () => {
    expect(SystemMigrationStatusSchema.parse('legacy_status')).toBe(UNKNOWN_ENUM_VALUE);
    expect(
      SystemMigrationProgressInputSchema.safeParse({
        key: 'system_migration:test',
        status: 'legacy_status'
      }).success
    ).toBe(false);
  });

  it('moderation read/query schemas degrade unknown enums while write/policy schemas reject invalid values', () => {
    expect(ModerationRecordSchema.shape.stage.parse('legacy_stage')).toBe(UNKNOWN_ENUM_VALUE);
    expect(ModerationRecordSchema.shape.verdict.parse('legacy_verdict')).toBe(UNKNOWN_ENUM_VALUE);
    expect(ModerationRecordSchema.shape.actionTaken.parse('legacy_action')).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(ModerationStageWriteSchema.safeParse('legacy_stage').success).toBe(false);
    expect(ModerationVerdictWriteSchema.safeParse('legacy_verdict').success).toBe(false);
    expect(ModerationActionWriteSchema.safeParse('legacy_action').success).toBe(false);

    expect(
      NodeModerationRecordSchema.parse({
        stage: 'legacy_stage',
        verdict: 'legacy_verdict',
        actionTaken: 'legacy_action'
      })
    ).toMatchObject({
      stage: UNKNOWN_ENUM_VALUE,
      verdict: UNKNOWN_ENUM_VALUE,
      actionTaken: UNKNOWN_ENUM_VALUE
    });

    const query = GetModerationRecordsBodySchema.parse({
      stage: 'legacy_stage',
      verdict: 'legacy_verdict'
    });
    expect(query.stage).toBeUndefined();
    expect(query.verdict).toBeUndefined();

    expect(
      SystemModerationPolicySchema.safeParse({
        enabled: true,
        suspectedRiskAction: 'legacy_action'
      }).success
    ).toBe(false);
  });

  it('usage, invoice, team, and openApiTag response schemas degrade unknown persisted enums while strict write/query APIs fail closed', () => {
    const usage = UsageListItemSchema.parse({
      id: '68ad85a7463006c963799a05',
      time: new Date('2026-01-01T00:00:00Z'),
      appName: 'Demo',
      source: 'legacy_source',
      sourceName: 'Demo',
      totalPoints: 10,
      list: [],
      sourceMember: { name: 'Alice', avatar: '', status: 'legacy_status' }
    });
    expect(usage.source).toBe(UNKNOWN_ENUM_VALUE);
    expect(usage.sourceMember.status).toBe('leave');

    const invoice = InvoiceRecordSchema.parse({
      _id: '68ad85a7463006c963799a05',
      teamId: '68ad85a7463006c963799a06',
      teamName: 'Acme Team',
      billIdList: [],
      organizationName: 'Acme',
      unifiedCreditCode: '91110000000000000X',
      emailAddress: 'billing@example.com',
      needSpecialInvoice: false,
      amount: 100,
      createTime: new Date('2026-01-01T00:00:00Z'),
      status: 99
    });
    // 未知开票状态安全回退为 completed，避免后台误展示“等待开票/操作开票”写按钮。
    expect(invoice.status).toBe(InvoiceStatusEnum.completed);

    const unInvoice = UnInvoiceListItemSchema.parse({
      _id: '68ad85a7463006c963799a05',
      orderId: 'ORD-001',
      type: 'legacy_order_type',
      price: 100,
      createTime: new Date('2026-01-01T00:00:00Z')
    });
    expect(unInvoice.type).toBe(UNKNOWN_ENUM_VALUE);

    expect(
      InvoiceSubmitBodySchema.safeParse({
        amount: 100,
        billIdList: ['68ad85a7463006c963799a05'],
        type: 99,
        organizationName: 'Acme',
        emailAddress: 'billing@example.com',
        needSpecialInvoice: false
      }).success
    ).toBe(false);

    expect(TeamListItemSchema.shape.role.parse('legacy_role')).toBeUndefined();
    expect(TeamListItemSchema.shape.role.parse(null)).toBeNull();
    expect(OpenApiTagTypeSchema.parse('legacy_tag_type')).toBe('custom');

    expect(
      ListCollectionV2BodySchema.safeParse({
        datasetId: '68ad85a7463006c963799a05',
        sortBy: 'legacy_sort',
        sortOrder: 'up'
      }).success
    ).toBe(false);
    expect(
      SearchDatasetBodySchema.safeParse({
        datasetId: '68ad85a7463006c963799a05',
        text: 'hello',
        usageScene: 'legacy_scene'
      }).success
    ).toBe(false);
  });
});
