import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type {
  ListPluginToolSecretsQueryType,
  ListPluginToolSecretsResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { Call } from '@test/utils/request';

const mocks = vi.hoisted(() => ({
  authCert: vi.fn(),
  authApp: vi.fn(),
  authUserPer: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  getChatSettingSelectedTools: vi.fn(),
  listPluginToolSecrets: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: mocks.authUserPer
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppDraftWorkflow: mocks.getAppDraftWorkflow
}));
vi.mock('@fastgpt/service/core/chat/setting/service', () => ({
  getChatSettingSelectedTools: mocks.getChatSettingSelectedTools
}));
vi.mock('@fastgpt/service/core/plugin/secret/orchestration', () => ({
  listPluginToolSecrets: mocks.listPluginToolSecrets
}));

const handler = (await import('@/pages/api/core/plugin/team/secret/list')).default;

describe('GET /api/core/plugin/team/secret/list canInspectSelectedSecret error classification', () => {
  const teamId = createEntityId();
  const tmbId = createEntityId();
  const appId = createEntityId();
  const selectedSecretId = createEntityId();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authCert.mockResolvedValue({ teamId, tmbId });
    mocks.listPluginToolSecrets.mockImplementation(async ({ canInspectSelectedSecret }) => {
      const rawInspection = canInspectSelectedSecret
        ? await canInspectSelectedSecret({
            secretId: selectedSecretId,
            pluginId: 'dalle3',
            source: 'system'
          })
        : false;
      const allowed =
        typeof rawInspection === 'boolean' ? rawInspection : Boolean(rawInspection?.allowed);
      return {
        mySecrets: [],
        teamSecrets: [],
        selectedSecretStatus: {
          id: selectedSecretId,
          exists: allowed,
          available: allowed,
          missingRequiredKeys: []
        }
      };
    });
  });

  const callList = (query: Partial<ListPluginToolSecretsQueryType>) =>
    Call<
      Record<string, never>,
      Partial<ListPluginToolSecretsQueryType>,
      ListPluginToolSecretsResponseType
    >(handler, { query });

  it('returns exists=false on expected app auth denial and propagates draft workflow DB errors', async () => {
    mocks.authApp.mockRejectedValueOnce(AppErrEnum.unAuthApp);

    const deniedRes = await callList({
      toolId: 'systemTool-dalle3',
      selectedSecretId,
      appId
    });
    expect(deniedRes.code).toBe(200);
    expect(deniedRes.data.selectedSecretStatus?.exists).toBe(false);

    mocks.authApp.mockResolvedValueOnce({
      app: { _id: appId, teamId }
    });
    mocks.getAppDraftWorkflow.mockRejectedValueOnce(new Error('mongo connection reset'));

    const errRes = await callList({
      toolId: 'systemTool-dalle3',
      selectedSecretId,
      appId
    });
    expect(errRes.code).toBe(500);
    expect(errRes.error).toBeInstanceOf(Error);
    expect((errRes.error as Error).message).toBe('mongo connection reset');
  });

  it('returns exists=false on expected team manage denial and propagates chat setting DB errors', async () => {
    mocks.authUserPer.mockRejectedValueOnce(TeamErrEnum.unAuthTeam);

    const deniedRes = await callList({
      toolId: 'systemTool-dalle3',
      selectedSecretId
    });
    expect(deniedRes.code).toBe(200);
    expect(deniedRes.data.selectedSecretStatus?.exists).toBe(false);

    mocks.authUserPer.mockResolvedValueOnce({ teamId, tmbId });
    mocks.getChatSettingSelectedTools.mockRejectedValueOnce(new Error('chat setting read timeout'));

    const errRes = await callList({
      toolId: 'systemTool-dalle3',
      selectedSecretId
    });
    expect(errRes.code).toBe(500);
    expect(errRes.error).toBeInstanceOf(Error);
    expect((errRes.error as Error).message).toBe('chat setting read timeout');
  });

  it('allows inspecting a bound secret when draft workflow contains the binding', async () => {
    mocks.authApp.mockResolvedValueOnce({
      app: { _id: appId, teamId }
    });
    mocks.getAppDraftWorkflow.mockResolvedValueOnce({
      nodes: [
        {
          nodeId: 'tool-1',
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'systemTool-dalle3',
          source: 'system',
          inputs: [
            {
              key: NodeInputKeyEnum.systemInputConfig,
              value: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId: selectedSecretId
              }
            }
          ]
        }
      ]
    });

    const allowedRes = await callList({
      toolId: 'systemTool-dalle3',
      selectedSecretId,
      appId
    });
    expect(allowedRes.code).toBe(200);
    expect(allowedRes.data.selectedSecretStatus?.exists).toBe(true);
  });
});
