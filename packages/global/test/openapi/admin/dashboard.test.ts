import { describe, expect, it } from 'vitest';
import { GetDataChartsQuerySchema } from '../../../openapi/admin/dashboard/api';
import { UpdateToolOrderBodySchema } from '../../../openapi/core/plugin/admin/tool/api';
import { UpdatePluginToolTagOrderBodySchema } from '../../../openapi/core/plugin/admin/tool/tag/api';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { UsageSourceEnum } from '../../../support/wallet/usage/constants';

const startTimeSchema = GetDataChartsQuerySchema.shape.startTime;

describe('admin dashboard & plugin order validation schemas', () => {
  it.each(['2026-08-01T00:00:00+08:00', '2026-08-01T00:00:00.000Z', '2026-01-01'])(
    'accepts parseable startTime: %s',
    (startTime) => {
      expect(startTimeSchema.safeParse(startTime).success).toBe(true);
      expect(
        GetDataChartsQuerySchema.safeParse({
          startTime,
          granularity: 'day',
          sources: [UsageSourceEnum.fastgpt]
        }).success
      ).toBe(true);
    }
  );

  it.each(['', '   ', 'not-a-date'])('rejects empty or unparseable startTime: %j', (startTime) => {
    expect(startTimeSchema.safeParse(startTime).success).toBe(false);
    const parsed = GetDataChartsQuerySchema.safeParse({ startTime });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(['startTime']);
    }
  });

  it('wires DashboardPath query schemas to GetDataChartsQuerySchema.shape.startTime validation', () => {
    for (const route of [
      '/proApi/admin/dashboard/getChatFormData',
      '/proApi/admin/dashboard/getWorkflowQpmRange',
      '/proApi/admin/dashboard/getPaysFormData',
      '/proApi/admin/dashboard/getUserFormData'
    ] as const) {
      const op = openAPIDocument.paths?.[route]?.get;
      expect(op?.parameters).toContainEqual(
        expect.objectContaining({
          name: 'startTime',
          in: 'query',
          required: true,
          schema: expect.objectContaining({ minLength: 1 })
        })
      );
    }
  });

  it('rejects empty IDs and non-finite orders in tool and tag reorder schemas', () => {
    const emptyPluginId = UpdateToolOrderBodySchema.safeParse({
      plugins: [{ pluginId: '', pluginOrder: 0 }]
    });
    expect(emptyPluginId.success).toBe(false);
    if (!emptyPluginId.success) {
      expect(emptyPluginId.error.issues[0]?.path).toEqual(['plugins', 0, 'pluginId']);
    }

    for (const badOrder of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalidOrder = UpdateToolOrderBodySchema.safeParse({
        plugins: [{ pluginId: 'tool-a', pluginOrder: badOrder }]
      });
      expect(invalidOrder.success).toBe(false);
      if (!invalidOrder.success) {
        expect(invalidOrder.error.issues[0]?.path).toEqual(['plugins', 0, 'pluginOrder']);
      }
    }

    const emptyTagId = UpdatePluginToolTagOrderBodySchema.safeParse({
      tags: [{ tagId: '', tagName: 'Tag', tagOrder: 0, isSystem: false }]
    });
    expect(emptyTagId.success).toBe(false);
    if (!emptyTagId.success) {
      expect(emptyTagId.error.issues[0]?.path).toEqual(['tags', 0, 'tagId']);
    }

    for (const badOrder of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalidTagOrder = UpdatePluginToolTagOrderBodySchema.safeParse({
        tags: [{ tagId: 'tag-1', tagName: 'Tag', tagOrder: badOrder, isSystem: false }]
      });
      expect(invalidTagOrder.success).toBe(false);
      if (!invalidTagOrder.success) {
        expect(invalidTagOrder.error.issues[0]?.path).toEqual(['tags', 0, 'tagOrder']);
      }
    }
  });

  it('provides OpenAPI description and example metadata for tool and tag order fields', () => {
    const toolItemShape = UpdateToolOrderBodySchema.shape.plugins.element.shape;
    expect(toolItemShape.pluginId.meta()).toEqual(
      expect.objectContaining({
        description: expect.stringMatching(/\S/),
        example: 'systemTool-googleSearch'
      })
    );
    expect(toolItemShape.pluginOrder.meta()).toEqual(
      expect.objectContaining({
        description: expect.stringMatching(/\S/),
        example: 1
      })
    );

    const tagItemShape = UpdatePluginToolTagOrderBodySchema.shape.tags.element.shape;
    expect(tagItemShape.tagId.meta()).toEqual(
      expect.objectContaining({
        description: expect.stringMatching(/\S/),
        example: 'tag-search'
      })
    );
    expect(tagItemShape.tagOrder.meta()).toEqual(
      expect.objectContaining({
        description: expect.stringMatching(/\S/),
        example: 1
      })
    );
  });
});
