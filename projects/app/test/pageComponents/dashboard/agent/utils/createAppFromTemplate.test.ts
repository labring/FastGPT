import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import type { AppTemplateSchemaType } from '@fastgpt/global/core/app/type';

const { getTemplateMarketItemDetailMock, postCreateAppMock, useAppTemplateMock } = vi.hoisted(
  () => ({
    getTemplateMarketItemDetailMock: vi.fn(),
    postCreateAppMock: vi.fn(),
    useAppTemplateMock: vi.fn()
  })
);

vi.mock('@/web/core/app/api/template', () => ({
  getTemplateMarketItemDetail: getTemplateMarketItemDetailMock
}));

vi.mock('@/web/core/app/api', () => ({
  postCreateApp: postCreateAppMock
}));

vi.mock('@/web/common/middle/tracks/utils', () => ({
  webPushTrack: {
    useAppTemplate: useAppTemplateMock
  }
}));

const { createAppFromTemplate } =
  await import('@/pageComponents/dashboard/agent/utils/createAppFromTemplate');

const t = (key: string) => key;

const makeTemplateDetail = (
  overrides: Omit<Partial<AppTemplateSchemaType>, 'workflow'> & { workflow: unknown }
) => ({
  templateId: 'tpl-1',
  name: 'Test Template',
  intro: 'intro',
  avatar: '/icon/logo.svg',
  tags: [],
  type: AppTypeEnum.simple,
  isActive: true,
  ...overrides
});

describe('createAppFromTemplate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    postCreateAppMock.mockResolvedValue('app-created-1');
  });

  it.each([
    {
      label: 'missing dataset',
      workflow: {
        aiSettings: { isResponseAnswerText: true, maxHistories: 6 },
        selectedTools: [],
        chatConfig: {}
      }
    },
    {
      label: 'empty aiSettings and dataset objects',
      workflow: {
        aiSettings: {},
        dataset: {}
      }
    }
  ])(
    'rejects invalid simple template ($label) without calling postCreateApp',
    async ({ workflow }) => {
      getTemplateMarketItemDetailMock.mockResolvedValue(
        makeTemplateDetail({ type: AppTypeEnum.simple, workflow })
      );

      await expect(
        createAppFromTemplate({
          templateId: 'tpl-invalid',
          type: AppTypeEnum.simple,
          t
        })
      ).rejects.toThrow('common:create_failed');

      expect(postCreateAppMock).not.toHaveBeenCalled();
      expect(useAppTemplateMock).not.toHaveBeenCalled();
    }
  );

  it('converts a valid simple template form to workflow nodes before calling postCreateApp', async () => {
    const validForm = getDefaultAppForm();
    getTemplateMarketItemDetailMock.mockResolvedValue(
      makeTemplateDetail({ type: AppTypeEnum.simple, workflow: validForm })
    );

    const res = await createAppFromTemplate({
      templateId: 'tpl-valid',
      t
    });

    expect(res).toEqual({ appId: 'app-created-1', appType: AppTypeEnum.simple });
    expect(postCreateAppMock).toHaveBeenCalledOnce();
    const payload = postCreateAppMock.mock.calls[0][0];
    expect(payload.nodes.length).toBeGreaterThan(0);
    expect(useAppTemplateMock).toHaveBeenCalledWith({
      id: 'app-created-1',
      name: 'Test Template'
    });
  });

  it('normalizes legacy/community simple templates missing defaults or with null optional fields', async () => {
    getTemplateMarketItemDetailMock.mockResolvedValue(
      makeTemplateDetail({
        type: AppTypeEnum.simple,
        workflow: {
          aiSettings: {
            model: 'gpt-4o',
            systemPrompt: 'You are a helpful assistant',
            temperature: null,
            maxToken: null,
            aiChatTopP: null
          },
          dataset: {
            datasets: []
          }
        }
      })
    );

    const res = await createAppFromTemplate({
      templateId: 'tpl-legacy-simple',
      t
    });

    expect(res).toEqual({ appId: 'app-created-1', appType: AppTypeEnum.simple });
    expect(postCreateAppMock).toHaveBeenCalledOnce();
    const payload = postCreateAppMock.mock.calls[0][0];
    expect(payload.nodes.length).toBeGreaterThan(0);
    expect(payload.chatConfig).toEqual({});
  });

  it('fails closed without calling postCreateApp when template type is unknown', async () => {
    await expect(
      createAppFromTemplate({
        templateId: 'tpl-unknown-arg',
        type: UNKNOWN_ENUM_VALUE,
        t
      })
    ).rejects.toThrow('app:unknown_app_type_tip');
    expect(getTemplateMarketItemDetailMock).not.toHaveBeenCalled();
    expect(postCreateAppMock).not.toHaveBeenCalled();

    getTemplateMarketItemDetailMock.mockResolvedValueOnce(
      makeTemplateDetail({
        type: UNKNOWN_ENUM_VALUE,
        workflow: { nodes: [], edges: [] }
      })
    );
    await expect(
      createAppFromTemplate({
        templateId: 'tpl-unknown-detail',
        t
      })
    ).rejects.toThrow('app:unknown_app_type_tip');
    expect(postCreateAppMock).not.toHaveBeenCalled();
    expect(useAppTemplateMock).not.toHaveBeenCalled();

    // 列表传入旧已知类型（advanced），但最新拉取的模板详情为 unknown：必须以详情为准并终止创建。
    getTemplateMarketItemDetailMock.mockResolvedValueOnce(
      makeTemplateDetail({
        type: UNKNOWN_ENUM_VALUE,
        workflow: { nodes: [], edges: [] }
      })
    );
    await expect(
      createAppFromTemplate({
        templateId: 'tpl-stale-list-type',
        type: AppTypeEnum.workflow,
        t
      })
    ).rejects.toThrow('app:unknown_app_type_tip');
    expect(postCreateAppMock).not.toHaveBeenCalled();
    expect(useAppTemplateMock).not.toHaveBeenCalled();

    // 列表传入类型与详情最新类型冲突时同样 fail-closed。
    getTemplateMarketItemDetailMock.mockResolvedValueOnce(
      makeTemplateDetail({
        type: AppTypeEnum.simple,
        workflow: getDefaultAppForm()
      })
    );
    await expect(
      createAppFromTemplate({
        templateId: 'tpl-conflict-type',
        type: AppTypeEnum.workflow,
        t
      })
    ).rejects.toThrow('app:unknown_app_type_tip');
    expect(postCreateAppMock).not.toHaveBeenCalled();
    expect(useAppTemplateMock).not.toHaveBeenCalled();
  });
});
