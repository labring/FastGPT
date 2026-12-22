import { expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { insertAppDoc } from '@test/utils/appFixture';
import { createAppVersionDoc } from '@test/utils/appVersionFixture';
import { createNextHttpContext } from '@test/utils/httpFixture';
import create from '@/pages/api/core/plugin/admin/tool/app/create';
import update from '@/pages/api/core/plugin/admin/tool/app/update';
import detail from '@/pages/api/core/plugin/admin/tool/detail';

vi.unmock('@fastgpt/service/common/logger');
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: vi.fn()
}));

const createDraftTool = async () => {
  const tmbId = createEntityId();
  const app = await insertAppDoc({
    type: AppTypeEnum.workflowTool,
    teamId: createEntityId(),
    tmbId
  });
  const appId = String(app._id);
  await createAppVersionDoc({ appId, tmbId, isPublish: false });
  return { appId, tmbId };
};

it('rejects creating or rebinding a system tool to a draft before writing', async () => {
  const { appId } = await createDraftTool();
  const repo = injectRepo(SystemPluginToolRepoToken);
  const body = { name: 'Orders', avatar: 'tool.svg', intro: 'Orders', associatedPluginId: appId };
  const request = createNextHttpContext({ body, headers: { cookie: 'NEXT_LOCALE=zh-CN' } });
  await create(request.req, request.res);
  expect(request.res.statusCode).toBe(400);
  expect(request.res.json).toHaveBeenCalledWith(
    expect.objectContaining({ message: '工作流工具尚未发布，请先发布该工具。' })
  );
  expect(
    (await repo.listAll()).some((tool) => tool.customConfig?.associatedPluginId === appId)
  ).toBe(false);

  const pluginId = `commercial-${createEntityId()}`;
  const originalId = createEntityId();
  await repo.create({
    data: { pluginId, customConfig: { name: 'Orders', associatedPluginId: originalId } }
  });
  const edit = createNextHttpContext({
    method: 'PUT',
    body: { id: pluginId, associatedPluginId: appId }
  });
  await update(edit.req, edit.res);
  expect(edit.res.statusCode).toBe(400);
  expect((await repo.findByPluginId({ pluginId }))?.customConfig?.associatedPluginId).toBe(
    originalId
  );
});

it('explains a broken association and recovers after publishing even with a newer draft', async () => {
  const { appId, tmbId } = await createDraftTool();
  const pluginId = `commercial-${createEntityId()}`;
  await injectRepo(SystemPluginToolRepoToken).create({
    data: { pluginId, customConfig: { name: 'Orders', associatedPluginId: appId } }
  });
  const repo = SystemToolRepo.getInstance();
  const read = createNextHttpContext({ method: 'GET', query: { toolId: pluginId } });
  await detail(read.req, read.res);
  expect(read.res.statusCode).toBe(400);
  await expect(repo.getSystemToolWorkflowRuntime({ pluginId })).rejects.toMatchObject({
    name: 'UserConfigError',
    message: 'app:custom_plugin_associated_plugin_unpublished'
  });

  const entry = {
    nodeId: 'start',
    name: 'Input',
    flowNodeType: FlowNodeTypeEnum.pluginInput,
    inputs: [],
    outputs: []
  };
  const version = await createAppVersionDoc({ appId, tmbId, isPublish: true, nodes: [entry] });
  await createAppVersionDoc({ appId, tmbId, isPublish: false });
  const retry = createNextHttpContext({
    body: { name: 'Orders', avatar: 'tool.svg', intro: 'Orders', associatedPluginId: appId }
  });
  await create(retry.req, retry.res);
  expect(retry.res.statusCode).toBe(200);
  expect((await repo.getSystemToolDetail({ pluginId })).version).toBe(version._id);
  expect((await repo.getSystemToolWorkflowRuntime({ pluginId })).nodes[0]?.nodeId).toBe('start');
});
