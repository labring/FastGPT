import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  MARKETPLACE_PLUGIN_TYPES,
  MarketplacePluginTypeReadSchema,
  MarketplacePluginTypeStrictSchema
} from '../../../../core/plugin/marketplace/type';
import { openAPIDocument } from '../../../../openapi/provider/devapi';
import { openAPIPaths, openAPITagGroups } from '../../../../openapi/path';
import { DevApiTagsMap } from '../../../../openapi/tag';
import {
  DeleteMarketplacePkgBodySchema,
  GetMarketplaceDownloadUrlQuerySchema,
  GetMarketplaceDownloadUrlsBodySchema,
  GetMarketplaceToolDetailQuerySchema,
  GetMarketplaceToolsBodySchema,
  MarketplaceToolBaseSchema
} from '../../../../openapi/core/plugin/marketplace/api';

const marketplaceOperations = [
  ['/marketplace/api/tool/list', 'post'],
  ['/marketplace/api/tool/detail', 'get'],
  ['/marketplace/api/tool/getDownloadUrl', 'get'],
  ['/marketplace/api/tool/getDownloadUrl', 'post'],
  ['/marketplace/api/tool/tags', 'get'],
  ['/marketplace/api/tool/versions', 'get'],
  ['/marketplace/api/modelPreset/downloadZip', 'get']
] as const;

describe('marketplace OpenAPI contracts', () => {
  it('places reverse invoke after Marketplace with only the system tools tag', () => {
    const reverseInvokeGroupIndex = openAPITagGroups.findIndex(
      ({ name }) => name === '通用-反向调用'
    );

    expect(DevApiTagsMap.appSystemTool).toBe('系统工具');
    expect(DevApiTagsMap.pluginMarketplace).toBe('工具');
    // alias removed
    expect(DevApiTagsMap.pluginMarketplace).toBe('工具');
    expect(openAPITagGroups[reverseInvokeGroupIndex - 1]).toEqual({
      name: '子服务-插件市场',
      tags: [DevApiTagsMap.pluginMarketplace]
    });
  });

  it('documents only Marketplace operations used by FastGPT App', () => {
    for (const [path, method] of marketplaceOperations) {
      expect(openAPIPaths[path]?.[method]).toBeDefined();
      expect(openAPIDocument.paths?.[path]?.[method]?.tags).toEqual([
        DevApiTagsMap.pluginMarketplace
      ]);
    }

    expect(openAPIPaths['/marketplace/api/tool/list']?.get).toBeUndefined();
    expect(openAPIPaths['/marketplace/api/admin/pkg/upload']).toBeUndefined();
    expect(openAPIPaths['/marketplace/api/admin/pkg/delete']).toBeUndefined();
    expect(openAPIPaths['/marketplace/api/admin/pkg/refresh']).toBeUndefined();
  });

  it('keeps tool-tag management outside of the Marketplace group', () => {
    expect(openAPIDocument.paths?.['/core/plugin/toolTag/list']?.get?.tags).not.toContain(
      DevApiTagsMap.pluginMarketplace
    );
  });

  it('validates marketplace tool schemas with tool and moderation types', () => {
    const validToolBody = GetMarketplaceToolsBodySchema.parse({
      type: 'tool',
      pageNum: 1,
      pageSize: 20
    });
    expect(validToolBody.type).toBe('tool');

    const validModerationBody = GetMarketplaceToolsBodySchema.parse({
      type: 'moderation',
      pageNum: 1,
      pageSize: 20
    });
    expect(validModerationBody.type).toBe('moderation');

    const baseRecord = {
      id: 'test-plugin',
      toolId: 'test-plugin',
      pluginId: 'test-plugin',
      name: { en: 'Test', 'zh-CN': '测试' },
      description: { en: 'Test plugin', 'zh-CN': '测试插件' },
      icon: 'icon',
      version: '1.0.0',
      etag: 'etag123',
      source: 'official',
      isLatestVersion: true,
      isToolset: false,
      downloadCount: 0
    };

    expect(MARKETPLACE_PLUGIN_TYPES).toEqual(['tool', 'moderation', 'externalDataset', 'model']);
    expect(MarketplacePluginTypeReadSchema.parse('future')).toBe(UNKNOWN_ENUM_VALUE);
    expect(MarketplacePluginTypeStrictSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);

    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord }).type).toBe('tool');
    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord, type: 'tool' }).type).toBe('tool');
    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord, type: 'moderation' }).type).toBe(
      'moderation'
    );
    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord, type: 'externalDataset' }).type).toBe(
      'externalDataset'
    );
    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord, type: 'model' }).type).toBe('model');
    expect(MarketplaceToolBaseSchema.parse({ ...baseRecord, type: 'future' }).type).toBe(
      UNKNOWN_ENUM_VALUE
    );

    expect(
      GetMarketplaceToolsBodySchema.parse({
        type: 'future',
        source: 'future',
        pageNum: 1,
        pageSize: 20
      })
    ).toMatchObject({ type: undefined, source: undefined });
    expect(GetMarketplaceToolDetailQuerySchema.parse({ toolId: 'tool-a' }).type).toBeUndefined();
    expect(
      GetMarketplaceToolDetailQuerySchema.safeParse({ toolId: 'tool-a', type: 'future' }).success
    ).toBe(false);
    expect(
      GetMarketplaceToolDetailQuerySchema.safeParse({
        toolId: 'tool-a',
        type: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);
    expect(
      GetMarketplaceDownloadUrlQuerySchema.safeParse({ toolId: 'tool-a', type: 'future' }).success
    ).toBe(false);
    expect(
      GetMarketplaceDownloadUrlQuerySchema.safeParse({
        toolId: 'tool-a',
        type: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);
    expect(
      GetMarketplaceDownloadUrlsBodySchema.parse({ toolIds: ['tool-a'] }).type
    ).toBeUndefined();
    expect(
      GetMarketplaceDownloadUrlsBodySchema.parse({
        toolIds: ['dify-dataset'],
        type: 'externalDataset'
      }).type
    ).toBe('externalDataset');
    expect(
      GetMarketplaceDownloadUrlsBodySchema.safeParse({
        toolIds: ['tool-a'],
        type: 'future'
      }).success
    ).toBe(false);
    expect(
      GetMarketplaceDownloadUrlsBodySchema.safeParse({
        toolIds: ['tool-a'],
        type: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);
    expect(
      DeleteMarketplacePkgBodySchema.safeParse({
        pluginId: 'tool-a',
        version: '1.0.0',
        type: 'future'
      }).success
    ).toBe(false);
    expect(
      DeleteMarketplacePkgBodySchema.safeParse({
        pluginId: 'tool-a',
        version: '1.0.0',
        type: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);
  });
});
