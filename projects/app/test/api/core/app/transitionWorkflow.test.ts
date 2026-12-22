import * as createapi from '@/pages/api/core/app/create';
import * as transitionapi from '@/pages/api/core/app/transitionWorkflow';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { configureAgentQuota } from './quotaTestUtils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type {
  CreateAppBodyType,
  CreateAppResponseType,
  TransitionWorkflowBodyType,
  TransitionWorkflowResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { countAppDocs, findAppById, insertAppDocs } from '@test/utils/appFixture';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import {
  countAppVersionDocs,
  findOneAppVersionDoc,
  updateOneAppVersionDoc
} from '@test/utils/appVersionFixture';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

const createHistoricalModules = (skillId: string) => [
  {
    nodeId: 'start-1',
    flowNodeType: 'workflowStart',
    name: 'Start',
    inputs: [
      {
        key: 'query',
        label: 'Query',
        renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
        selectedTypeIndex: 1,
        value: ['deleted-node', 'output']
      },
      {
        key: NodeInputKeyEnum.skills,
        renderTypeList: [FlowNodeInputTypeEnum.selectSkill],
        value: [{ skillId }]
      }
    ],
    outputs: []
  }
];

const referenceSnapshots = [
  {
    reference: ['deleted-node', 'output'] as [string, string],
    sourceLabel: 'Deleted node'
  }
];

describe('Transition workflow', () => {
  it.each([false, true])('drops dangling edges when createNew is %s', async (createNew) => {
    const { owner } = await getFakeUsers(0);
    const sourceAppId = await createapi.onCreateApp({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'Simple app',
      type: AppTypeEnum.simple,
      nodes: []
    });
    const liveEdge = {
      source: 'start-1',
      target: 'answer-1',
      sourceHandle: 'start-1-source-right',
      targetHandle: 'answer-1-target-left'
    };
    await updateOneAppVersionDoc(
      { appId: sourceAppId, isPublish: false },
      {
        $set: {
          nodes: [
            { nodeId: 'start-1', flowNodeType: 'workflowStart', inputs: [], outputs: [] },
            { nodeId: 'answer-1', flowNodeType: 'answerNode', inputs: [], outputs: [] }
          ],
          edges: [liveEdge, { ...liveEdge, source: 'deleted-node' }]
        }
      }
    );

    const result = await Call<TransitionWorkflowBodyType, never, TransitionWorkflowResponseType>(
      transitionapi.default,
      { auth: owner, body: { appId: sourceAppId, createNew } }
    );
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc(
      createNew ? { appId: result.data?.id } : { appId: sourceAppId, isAutoSave: true }
    );
    expect(version?.edges).toMatchObject([liveEdge]);
  });

  it.each([false, true])('writes canonical workflow when createNew is %s', async (createNew) => {
    const [user] = (await getFakeUsers(1)).members;
    const skill = await insertAgentSkillDoc({
      name: 'Transition skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    const skillId = String(skill._id);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: user.teamId,
      resourceId: null,
      tmbId: user.tmbId,
      permission: TeamAppCreatePermissionVal
    });
    const createResult = await Call<
      CreateAppBodyType,
      Record<string, never>,
      CreateAppResponseType
    >(createapi.default, {
      auth: user,
      body: { name: 'simple app', type: AppTypeEnum.simple, nodes: [] }
    });
    const sourceAppId = createResult.data!;
    const copiedResources = [{ type: 'skill' as const, id: 'copied-skill' }];
    await updateOneAppVersionDoc(
      { appId: sourceAppId, isPublish: false },
      {
        $set: {
          nodes: createHistoricalModules(skillId),
          referenceSnapshots: [
            ...referenceSnapshots,
            { reference: ['orphan', 'output'], sourceLabel: 'Orphaned snapshot' }
          ],
          resources: copiedResources
        }
      }
    );

    const result = await Call<
      TransitionWorkflowBodyType,
      Record<string, never>,
      TransitionWorkflowResponseType
    >(transitionapi.default, {
      auth: user,
      body: { appId: sourceAppId, createNew }
    });
    const appId = createNew ? result.data?.id : sourceAppId;
    if (!appId) throw new Error('Expected appId');
    const [app, version] = await Promise.all([
      findAppById(appId),
      createNew
        ? findOneAppVersionDoc({ appId })
        : findOneAppVersionDoc({ appId, isAutoSave: true })
    ]);
    const input = version?.nodes?.[0]?.inputs[0];

    expect(result.code).toBe(200);
    expect(app?.type).toBe(AppTypeEnum.workflow);
    expect(input?.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input).not.toHaveProperty('selectedTypeIndex');
    expect(version?.referenceSnapshots).toEqual(referenceSnapshots);
    expect(version?.resources).toEqual(
      createNew ? [{ type: 'skill', id: skillId }] : copiedResources
    );
  });

  it('rejects a new workflow at the Agent limit without leaking legacy Mongo avatar copies and allows conversion in place', async () => {
    configureAgentQuota();
    const { owner } = await getFakeUsers(0);
    const imageRepo = injectRepo(ImageRepoToken);
    const sourceImage = await imageRepo.create({
      data: {
        teamId: owner.teamId,
        binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        metadata: { mime: 'image/png' }
      }
    });
    const legacyAvatarUrl = `${imageBaseUrl}${sourceImage._id}.png`;
    const sourceId = await createapi.onCreateApp({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'source',
      avatar: legacyAvatarUrl,
      type: AppTypeEnum.simple,
      nodes: []
    });
    await insertAppDocs(
      Array.from({ length: 9 }, () => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'existing Agent',
        type: AppTypeEnum.chatAgent
      }))
    );

    const denied = await Call<TransitionWorkflowBodyType>(transitionapi.default, {
      auth: owner,
      body: { appId: sourceId, createNew: true }
    });
    expect(denied.error).toBe(TeamErrEnum.appAmountNotEnough);
    expect(await countAppVersionDocs()).toBe(1);
    expect(await imageRepo.deleteByTeam({ teamId: owner.teamId })).toBe(1);

    const converted = await Call<TransitionWorkflowBodyType>(transitionapi.default, {
      auth: owner,
      body: { appId: sourceId, createNew: false }
    });
    expect(converted.code).toBe(200);
    expect((await findAppById(sourceId))?.type).toBe(AppTypeEnum.workflow);
    expect(await countAppDocs({ teamId: owner.teamId })).toBe(10);
  });
});
