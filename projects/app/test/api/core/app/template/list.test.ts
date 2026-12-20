import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  ListAppTemplateQueryType,
  ListAppTemplateResponseType
} from '@fastgpt/global/openapi/core/app/template/api';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

const mocks = vi.hoisted(() => ({ getAppTemplateData: vi.fn() }));

vi.mock('@fastgpt/service/core/app/templates/service', () => ({
  getAppTemplateData: () => ({ get: mocks.getAppTemplateData })
}));

import handler from '@/pages/api/core/app/template/list';

describe('template list api', () => {
  it('returns experienceUrl for market cards and preserves unknown types in full market list', async () => {
    const users = await getFakeUsers(1);
    mocks.getAppTemplateData.mockResolvedValue([
      {
        templateId: 'community-demo',
        name: 'Demo',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        experienceUrl: 'https://demo.example.com',
        workflow: { nodes: [], edges: [] }
      },
      {
        templateId: 'community-future',
        name: 'Future Template',
        intro: 'future',
        avatar: '',
        tags: [],
        type: UNKNOWN_ENUM_VALUE,
        isActive: true,
        userGuide: { type: UNKNOWN_ENUM_VALUE, link: 'https://example.com/guide' },
        workflow: { nodes: [], edges: [] }
      }
    ]);

    const res = await Call<unknown, ListAppTemplateQueryType, ListAppTemplateResponseType>(
      handler,
      {
        auth: users.members[0],
        query: { type: 'all' }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(2);
    expect(res.data.list[0].experienceUrl).toBe('https://demo.example.com');
    expect(res.data.list[1]).toMatchObject({
      templateId: 'community-future',
      type: UNKNOWN_ENUM_VALUE,
      userGuide: { type: UNKNOWN_ENUM_VALUE, link: 'https://example.com/guide' }
    });
  });

  it('excludes unknown and tool types before computing total when sampling randomNumber under type=all', async () => {
    const users = await getFakeUsers(1);
    mocks.getAppTemplateData.mockResolvedValue([
      {
        templateId: 'tpl-workflow',
        name: 'Workflow',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: { nodes: [], edges: [] }
      },
      {
        templateId: 'tpl-tool',
        name: 'Tool',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflowTool,
        isActive: true,
        workflow: { nodes: [], edges: [] }
      },
      {
        templateId: 'tpl-unknown',
        name: 'Future',
        intro: '',
        avatar: '',
        tags: [],
        type: UNKNOWN_ENUM_VALUE,
        isActive: true,
        workflow: { nodes: [], edges: [] }
      }
    ]);

    const sampled = await Call<unknown, ListAppTemplateQueryType, ListAppTemplateResponseType>(
      handler,
      {
        auth: users.members[0],
        query: { type: 'all', randomNumber: 3 }
      }
    );

    expect(sampled.code).toBe(200);
    expect(sampled.data.total).toBe(1);
    expect(sampled.data.list.map((item) => item.templateId)).toEqual(['tpl-workflow']);

    // 显式请求工具模板时仍保留工具类型，不误杀明确筛选。
    const toolSampled = await Call<unknown, ListAppTemplateQueryType, ListAppTemplateResponseType>(
      handler,
      {
        auth: users.members[0],
        query: { type: AppTypeEnum.workflowTool, randomNumber: 3 }
      }
    );
    expect(toolSampled.code).toBe(200);
    expect(toolSampled.data.total).toBe(1);
    expect(toolSampled.data.list.map((item) => item.templateId)).toEqual(['tpl-tool']);
  });

  it('rejects unknown query type on write/query boundary', async () => {
    const users = await getFakeUsers(1);
    mocks.getAppTemplateData.mockClear();
    const res = await Call(handler, {
      auth: users.members[0],
      query: { type: 'future_app_type' }
    });
    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
    expect(mocks.getAppTemplateData).not.toHaveBeenCalled();
  });
});
