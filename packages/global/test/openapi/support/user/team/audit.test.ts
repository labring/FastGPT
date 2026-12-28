import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createSchema } from 'zod-openapi';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { openApiDocumentOptions } from '@fastgpt/global/openapi/generation';
import {
  AdminAuditExportBodySchema,
  AdminAuditFilterSchema,
  AdminAuditListBodySchema,
  AdminAuditListItemSchema
} from '@fastgpt/global/openapi/admin/system/audit/api';
import {
  AuditFilterSchema,
  AuditListBodySchema,
  AuditListItemSchema,
  AuditExportBodySchema,
  type AuditListItemType
} from '@fastgpt/global/openapi/support/user/team/audit/api';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  type AuditEventParamsType,
  type DatasetAuditEventParamsType
} from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  normalizeAuditListResources
} from '@fastgpt/global/support/user/audit/type';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';

const filters = {
  dateStart: '2026-03-07T00:00:00.000+08:00',
  dateEnd: '2026-03-09T23:59:59.999+08:00'
};

describe('team audit date contracts', () => {
  beforeEach(() => {
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers().setSystemTime(new Date('2026-11-08T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('keeps milliseconds and embedded offsets without a separate timezone', () => {
    expect(AuditListBodySchema.parse({ ...filters, pageNum: 3, pageSize: 20 })).toMatchObject(
      filters
    );
    expect(
      AuditExportBodySchema.parse({
        ...filters,
        locale: 'zh-CN',
        timezone: 'Asia/Shanghai',
        pageNum: 3,
        pageSize: 20
      })
    ).toEqual({ ...filters, locale: 'zh-CN' });
  });

  it.each([
    { dateStart: undefined },
    { dateEnd: undefined },
    { dateStart: '' },
    { dateStart: 'invalid' },
    { dateStart: '2026-02-30T00:00:00.000Z' },
    { dateStart: '2026-03-10T00:00:00.000+08:00' }
  ])('rejects incomplete or invalid range %j', (changes) => {
    const input = { ...filters, ...changes };
    expect(AuditListBodySchema.safeParse(input).success).toBe(false);
    expect(AuditExportBodySchema.safeParse({ ...input, locale: 'en' }).success).toBe(false);
  });

  it.each(['UTC', 'Asia/Shanghai', 'America/New_York'])(
    'accepts offsetless endpoints as server-local time: %s',
    (server) => {
      vi.stubEnv('TZ', server);
      const input = { dateStart: '2026-11-02T00:00:00.000', dateEnd: '2026-11-02T23:59:59.999' };
      for (const schema of [AuditListBodySchema, AuditExportBodySchema]) {
        const parsed = schema.parse({ ...input, locale: 'en' });
        expect(parsed).toMatchObject(input);
        expect(new Date(parsed.dateStart)).toEqual(new Date(2026, 10, 2));
        expect(new Date(parsed.dateEnd)).toEqual(new Date(2026, 10, 2, 23, 59, 59, 999));
      }
    }
  );

  it.each([
    {
      transition: 'fixed +08:00',
      clocks: ['2026-03-08T18:00:00Z'],
      ...filters
    },
    {
      transition: 'UTC',
      clocks: ['2026-03-09T23:00:00Z'],
      dateStart: '2026-03-09T00:00:00.000Z',
      dateEnd: '2026-03-09T23:59:59.999Z'
    },
    {
      transition: 'fall back',
      clocks: ['2026-11-01T04:30:00Z', '2026-11-01T06:30:00Z', '2026-11-01T17:00:00Z'],
      dateStart: '2026-10-26T00:00:00.000-04:00',
      dateEnd: '2026-11-01T23:59:59.999-05:00'
    },
    {
      transition: 'spring forward',
      clocks: ['2026-03-08T05:30:00Z', '2026-03-08T07:30:00Z', '2026-03-08T16:00:00Z'],
      dateStart: '2026-03-02T00:00:00.000-05:00',
      dateEnd: '2026-03-08T23:59:59.999-04:00'
    }
  ])(
    'preserves the browser range before and after a clock transition: $transition',
    ({ clocks, dateStart, dateEnd }) => {
      for (const clock of clocks) {
        vi.setSystemTime(new Date(clock));
        for (const schema of [AuditListBodySchema, AuditExportBodySchema]) {
          expect(schema.parse({ dateStart, dateEnd, locale: 'en' })).toMatchObject({
            dateStart,
            dateEnd
          });
        }
      }
    }
  );

  it('leaves future calendar selection to the UI without changing absolute API boundaries', () => {
    const input = {
      dateStart: '2099-11-01T00:00:00.000-04:00',
      dateEnd: '2099-11-02T23:59:59.999-05:00',
      locale: 'en'
    };
    for (const schema of [AuditListBodySchema, AuditExportBodySchema]) {
      expect(schema.parse(input)).toMatchObject({
        dateStart: input.dateStart,
        dateEnd: input.dateEnd
      });
    }
  });

  it('allows online logs older than 180 days and single days', () => {
    expect(
      AuditListBodySchema.safeParse({
        dateStart: '2020-01-01T00:00:00.000+08:00',
        dateEnd: '2020-01-01T23:59:59.999+08:00'
      }).success
    ).toBe(true);
  });

  it('strips client teamId and preserves empty selection vs all', () => {
    const parsed = AuditExportBodySchema.parse({
      ...filters,
      locale: 'en',
      teamId: 'other-team',
      tmbIds: [],
      events: []
    });
    expect(parsed).not.toHaveProperty('teamId');
    expect(parsed).toMatchObject({ tmbIds: [], events: [] });
    expect(AuditExportBodySchema.parse({ ...filters, locale: 'en' })).not.toHaveProperty('events');
    expect(AuditExportBodySchema.parse({ ...filters, locale: 'tr-TR' }).locale).toBe('tr-TR');
    expect(AuditExportBodySchema.parse({ ...filters, locale: 'ja-JP' }).locale).toBe('en');
    expect(AuditExportBodySchema.safeParse(filters).success).toBe(false);
    expect(AuditExportBodySchema.safeParse({ ...filters, locale: 123 }).success).toBe(false);
  });

  it('falls back unrecognized list item events to unknown instead of failing validation', () => {
    const parsed = AuditListItemSchema.parse({
      _id: '68ad85a7463006c963799a10',
      sourceMember: {
        name: 'Alice',
        status: 'active'
      },
      event: 'LEGACY_REMOVED_EVENT',
      timestamp: '2026-01-02T00:00:00.000Z',
      metadata: {}
    });
    expect(parsed.event).toBe('unknown');
  });

  it('preserves optional currentType on list item resources alongside snapshot type', () => {
    const parsed = AuditListItemSchema.parse({
      _id: '68ad85a7463006c963799a10',
      sourceMember: {
        name: 'Alice',
        status: 'active'
      },
      event: 'RESUME_INHERIT_PERMISSION',
      timestamp: '2026-01-02T00:00:00.000Z',
      resources: [
        {
          type: AuditResourceTypeEnum.appFolder,
          currentType: AuditResourceTypeEnum.toolFolder,
          id: '68ad85a7463006c963799a05',
          name: 'Shared Folder'
        }
      ],
      metadata: {
        newItemNames: ['name', 'type']
      }
    });
    expect(parsed.resources?.[0]).toEqual({
      type: AuditResourceTypeEnum.appFolder,
      currentType: AuditResourceTypeEnum.toolFolder,
      id: '68ad85a7463006c963799a05',
      name: 'Shared Folder'
    });
    expect(parsed.metadata).toEqual({ newItemNames: ['name', 'type'] });
  });

  it('ignores unknown currentType on list item resources without dropping the snapshot', () => {
    const parsed = AuditListItemSchema.parse({
      _id: '68ad85a7463006c963799a10',
      sourceMember: {
        name: 'Alice',
        status: 'active'
      },
      event: 'RESUME_INHERIT_PERMISSION',
      timestamp: '2026-01-02T00:00:00.000Z',
      resources: [
        {
          type: AuditResourceTypeEnum.appFolder,
          currentType: 'futureResourceType',
          id: '68ad85a7463006c963799a05',
          name: 'Shared Folder'
        }
      ],
      metadata: {}
    });
    expect(parsed.resources?.[0]).toEqual({
      type: AuditResourceTypeEnum.appFolder,
      currentType: undefined,
      id: '68ad85a7463006c963799a05',
      name: 'Shared Folder'
    });
  });

  it('rejects unrecognized team event filter items strictly to align with admin audit filters', () => {
    expect(
      AuditListBodySchema.safeParse({
        ...filters,
        events: [AuditEventEnum.LOGIN, 'FUTURE_TEAM_EVENT']
      }).success
    ).toBe(false);

    expect(
      AuditListBodySchema.safeParse({
        ...filters,
        events: ['FUTURE_TEAM_EVENT']
      }).success
    ).toBe(false);

    expect(
      AuditExportBodySchema.safeParse({
        ...filters,
        locale: 'zh-CN',
        events: ['FUTURE_TEAM_EVENT']
      }).success
    ).toBe(false);

    expect(AuditListBodySchema.safeParse({ ...filters, events: 'LOGIN' }).success).toBe(false);
  });

  it('degrades unknown scope, resource type, and collectionType on list read while stripping unknown extra fields', () => {
    const objectId = '68ad85a7463006c963799a05';
    const parsed = AuditListItemSchema.parse({
      _id: '68ad85a7463006c963799a10',
      sourceMember: { name: 'Alice', status: 'active' },
      scope: 'future_scope',
      event: 'FUTURE_EVENT',
      timestamp: '2026-01-02T00:00:00.000Z',
      resources: [
        {
          type: 'futureWidget',
          id: objectId,
          name: 'Widget A',
          currentType: 'futureCurrent',
          extraFutureField: 'ignored'
        },
        {
          type: AuditResourceTypeEnum.collection,
          id: objectId,
          datasetId: objectId,
          name: 'guide.pdf',
          collectionType: 'future_collection_type',
          datasetName: 'Docs',
          extraFutureField: 'ignored'
        }
      ],
      metadata: { note: 'kept' }
    });

    expect(parsed.scope).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsed.event).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsed.resources).toEqual([
      {
        type: UNKNOWN_ENUM_VALUE,
        id: objectId,
        name: 'Widget A',
        currentType: undefined
      },
      {
        type: AuditResourceTypeEnum.collection,
        id: objectId,
        datasetId: objectId,
        name: 'guide.pdf',
        collectionType: undefined,
        currentType: undefined,
        datasetName: 'Docs'
      }
    ]);
    expect(parsed.resources?.[0]).not.toHaveProperty('extraFutureField');

    // normalizeAuditListResources 同时保留未知 collectionType 集合记录与未知资源类型快照
    expect(
      normalizeAuditListResources([
        {
          type: AuditResourceTypeEnum.collection,
          id: objectId,
          datasetId: objectId,
          name: 'guide.pdf',
          collectionType: 'future_collection_type'
        },
        {
          type: 'futureWidget',
          id: objectId,
          name: 'Widget A',
          currentType: 'futureCurrent'
        },
        {
          type: AuditResourceTypeEnum.collection,
          id: objectId,
          datasetId: objectId,
          name: 'guide.pdf',
          collectionType: DatasetCollectionTypeEnum.file
        }
      ])
    ).toEqual([
      {
        type: AuditResourceTypeEnum.collection,
        id: objectId,
        datasetId: objectId,
        name: 'guide.pdf'
      },
      {
        type: UNKNOWN_ENUM_VALUE,
        id: objectId,
        name: 'Widget A'
      },
      {
        type: AuditResourceTypeEnum.collection,
        id: objectId,
        datasetId: objectId,
        name: 'guide.pdf',
        collectionType: DatasetCollectionTypeEnum.file
      }
    ]);
  });

  it('validates admin audit filters strictly and degrades unknown admin list response enums', () => {
    expect(
      AdminAuditListBodySchema.parse({
        events: [AdminAuditEventEnum.ADMIN_SWITCH_TEAM]
      }).events
    ).toEqual([AdminAuditEventEnum.ADMIN_SWITCH_TEAM]);

    // 管理员筛选严格拒绝未知事件，避免 pro 侧将空数组归一化为全量管理员日志
    expect(
      AdminAuditListBodySchema.safeParse({
        events: ['FUTURE_ADMIN_EVENT']
      }).success
    ).toBe(false);
    expect(
      AdminAuditExportBodySchema.safeParse({
        ...filters,
        locale: 'zh-CN',
        events: ['FUTURE_ADMIN_EVENT']
      }).success
    ).toBe(false);

    const parsedAdminItem = AdminAuditListItemSchema.parse({
      _id: '68ad85a7463006c963799a10',
      sourceMember: { name: 'Root', status: 'active' },
      event: 'FUTURE_ADMIN_EVENT',
      timestamp: '2026-01-02T00:00:00.000Z',
      resources: [
        {
          type: 'futureAdminEntity',
          id: '68ad85a7463006c963799a05',
          name: 'Future Target',
          extraField: true
        }
      ],
      metadata: { detail: 'kept' }
    });
    expect(parsedAdminItem.event).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedAdminItem.resources).toEqual([
      {
        type: UNKNOWN_ENUM_VALUE,
        id: '68ad85a7463006c963799a05',
        name: 'Future Target',
        currentType: undefined
      }
    ]);
  });

  it('generates clean OpenAPI schemas for team and admin audit request/response contracts', () => {
    const teamReq = createSchema(AuditFilterSchema, {
      io: 'input',
      opts: openApiDocumentOptions
    }).schema;
    expect(teamReq).toMatchObject({
      type: 'object',
      required: ['dateStart', 'dateEnd'],
      properties: {
        events: {
          type: 'array',
          items: {
            type: 'string',
            enum: expect.arrayContaining([AuditEventEnum.LOGIN])
          }
        }
      }
    });

    const adminReq = createSchema(AdminAuditFilterSchema, {
      io: 'input',
      opts: openApiDocumentOptions
    }).schema;
    expect(adminReq).toMatchObject({
      type: 'object',
      properties: {
        events: {
          type: 'array',
          items: {
            type: 'string',
            enum: expect.arrayContaining([AdminAuditEventEnum.ADMIN_SWITCH_TEAM])
          }
        }
      }
    });

    const teamRes = createSchema(AuditListItemSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    }).schema;
    expect(teamRes).toMatchObject({
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['member', 'system', UNKNOWN_ENUM_VALUE]
        },
        event: {
          type: 'string',
          enum: expect.arrayContaining([AuditEventEnum.LOGIN, UNKNOWN_ENUM_VALUE])
        },
        metadata: {
          type: 'object',
          additionalProperties: {
            anyOf: expect.arrayContaining([
              expect.objectContaining({ type: 'string' }),
              expect.objectContaining({ type: 'array', items: { type: 'string' } }),
              expect.objectContaining({ type: 'boolean' }),
              expect.objectContaining({ type: 'number' })
            ])
          }
        }
      }
    });

    // 编译期防回归守卫：确保所有团队审计事件参数（Date 经 preprocess 转为 string 后）均被响应契约 metadata 覆盖。
    type ExtractNormalizedValues<TMap> = {
      [K in keyof TMap]: {
        [P in keyof TMap[K]]-?: Exclude<TMap[K][P], undefined> extends infer V
          ? V extends Date
            ? string
            : V
          : never;
      }[keyof TMap[K]];
    }[keyof TMap];
    type AllTeamAuditParamValue =
      | ExtractNormalizedValues<AuditEventParamsType>
      | ExtractNormalizedValues<DatasetAuditEventParamsType>;
    type AssertAllTeamAuditMetadataSupported<T extends AuditListItemType['metadata'][string]> = T;
    const _assertMetadataUnionCoversAllTeamEvents: AssertAllTeamAuditMetadataSupported<AllTeamAuditParamValue> = 0;
    expect(_assertMetadataUnionCoversAllTeamEvents).toBe(0);

    const adminRes = createSchema(AdminAuditListItemSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    }).schema;
    expect(adminRes).toMatchObject({
      type: 'object',
      properties: {
        event: {
          type: 'string',
          enum: expect.arrayContaining([AdminAuditEventEnum.ADMIN_SWITCH_TEAM, UNKNOWN_ENUM_VALUE])
        }
      }
    });
  });
});
