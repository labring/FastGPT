import { describe, expect, it } from 'vitest';
import updateHandler from '@/pages/api/core/app/update';
import listV2Handler from '@/pages/api/core/app/listV2';
import detailHandler from '@/pages/api/core/app/detail';
import publishHandler from '@/pages/api/core/app/version/publish';
import chatInitHandler from '@/pages/api/core/chat/init';
import { onCreateApp } from '@/pages/api/core/app/create';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type {
  GetAppDetailQueryType,
  GetAppDetailResponseType,
  ListAppV2BodyType,
  ListAppV2ResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import type {
  PublishAppBodyType,
  PublishAppQueryType,
  PublishAppResponseType
} from '@fastgpt/global/openapi/core/app/version/api';
import type {
  InitChatQueryType,
  InitChatResponseType
} from '@fastgpt/global/openapi/core/chat/controler/api';
import { findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import {
  createAppVersionDoc,
  findOneAppVersionDoc,
  updateManyAppVersionDocs
} from '@test/utils/appVersionFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('unknown app.type read degradation and write fail-closed boundaries', () => {
  it('degrades unknown app.type in listV2 while failing closed on write/auth paths for owner and root without mutating DB', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Future Type App'
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { type: 'future_app_type' } }
    });

    const listRes = await Call<ListAppV2BodyType, Record<string, never>, ListAppV2ResponseType>(
      listV2Handler,
      {
        auth: owner,
        body: { appIds: [String(app._id)] }
      }
    );
    expect(listRes.code).toBe(200);
    expect(listRes.data.total).toBe(1);
    expect(listRes.data.list[0]).toMatchObject({
      _id: String(app._id),
      name: 'Future Type App',
      type: UNKNOWN_ENUM_VALUE
    });

    const ownerUpdateRes = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: { name: 'Should Not Overwrite' }
    });
    expect(ownerUpdateRes.code).toBe(500);
    expect(ownerUpdateRes.error).toBeInstanceOf(DbRecordCorruptedError);

    const rootUpdateRes = await Call(updateHandler, {
      auth: { ...owner, isRoot: true },
      query: { appId: String(app._id) },
      body: { name: 'Root Should Not Overwrite' }
    });
    expect(rootUpdateRes.code).toBe(500);
    expect(rootUpdateRes.error).toBeInstanceOf(DbRecordCorruptedError);

    // 确认鉴权/写入口 fail-closed 后数据库原记录未被任何改写。
    const persistedFutureApp = await findAppById(app._id);
    expect(persistedFutureApp).toMatchObject({
      name: 'Future Type App',
      type: 'future_app_type'
    });

    // 写契约拒绝直接写入未知 app.type（在 parseApiInput 边界拦截，即使针对已知类型应用也不可写入）。
    const knownApp = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Known Type App'
    });
    const badTypeBodyRes = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(knownApp._id) },
      body: { type: 'future_app_type' }
    });
    expect(badTypeBodyRes.code).toBe(500);
    expect(badTypeBodyRes.error).toBeInstanceOf(ApiRequestInputParseError);
    if (badTypeBodyRes.error instanceof ApiRequestInputParseError) {
      expect(badTypeBodyRes.error.cause.issues.map((issue) => issue.path)).toContainEqual(['type']);
    }
    expect((await findAppById(knownApp._id))?.type).toBe(AppTypeEnum.simple);
  });

  it('degrades persisted future ttsConfig.type to none across detail and chat init without mutating DB while rejecting future TTS on write', async () => {
    const { owner } = await getFakeUsers(1);
    const appId = await onCreateApp({
      name: 'Future TTS App',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Start',
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: { welcomeText: 'hello' }
    });

    await updateManyAppVersionDocs(
      { appId },
      {
        $set: {
          chatConfig: {
            welcomeText: 'hello',
            ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
          }
        }
      }
    );

    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId }
    });
    expect(detailRes.code).toBe(200);
    expect(detailRes.data.chatConfig.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-tts'
    });

    const chatInitRes = await Call<Record<string, never>, InitChatQueryType, InitChatResponseType>(
      chatInitHandler,
      {
        auth: owner,
        query: {
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId: 'chat-future-tts'
        }
      }
    );
    expect(chatInitRes.code, JSON.stringify(chatInitRes)).toBe(200);
    expect(chatInitRes.data.app.chatConfig?.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-tts'
    });

    // 读降级绝不把展示默认值回写持久化文档。
    const persistedVersion = await findOneAppVersionDoc({ appId });
    expect(persistedVersion?.chatConfig?.ttsConfig).toEqual({
      type: 'future_tts',
      model: 'legacy-tts'
    });

    // 写入/发布路径依然严格拒绝未知 ttsConfig.type。
    const publishBadTtsRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [
          {
            nodeId: 'start-1',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            name: 'Start',
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {
          ttsConfig: { type: 'future_tts' }
        }
      }
    });
    expect(publishBadTtsRes.code).toBe(500);
    expect(publishBadTtsRes.error).toBeInstanceOf(ApiRequestInputParseError);
    if (publishBadTtsRes.error instanceof ApiRequestInputParseError) {
      expect(publishBadTtsRes.error.cause.issues.map((issue) => issue.path)).toContainEqual([
        'chatConfig',
        'ttsConfig',
        'type'
      ]);
    }
  });

  it('preserves persisted future ttsConfig.type on auto-save/publish when editor only edits other fields and echoes none', async () => {
    const { owner } = await getFakeUsers(1);
    const workflowNodes = [
      {
        nodeId: 'start-1',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        name: 'Start',
        inputs: [],
        outputs: []
      }
    ];
    const appId = await onCreateApp({
      name: 'Future TTS AutoSave App',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      chatConfig: { welcomeText: 'hello' }
    });

    const autoSaveDraft = await createAppVersionDoc({
      appId,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      isAutoSave: true,
      isPublish: false,
      versionName: 'app:auto_save',
      time: new Date(Date.now() + 1000),
      chatConfig: {
        welcomeText: 'hello',
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      }
    });

    // 1. 读详情返回降级后的 none，不暴露未登记模式给旧编辑器。
    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId }
    });
    expect(detailRes.code).toBe(200);
    expect(detailRes.data.chatConfig.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-tts'
    });

    // 2. 编辑器仅改欢迎语并按详情回显提交 autoSave=true（携带 ttsConfig.type='none'）。
    const autoSaveRes = await Call<PublishAppBodyType, PublishAppQueryType, PublishAppResponseType>(
      publishHandler,
      {
        auth: owner,
        query: { appId },
        body: {
          nodes: workflowNodes,
          edges: [],
          chatConfig: {
            ...detailRes.data.chatConfig,
            welcomeText: 'hello updated',
            welcomeConfig: {
              ...detailRes.data.chatConfig.welcomeConfig,
              welcomeText: 'hello updated'
            }
          },
          autoSave: true,
          isPublish: false,
          returnWorkflow: true
        }
      }
    );
    expect(autoSaveRes.code, JSON.stringify(autoSaveRes)).toBe(200);
    expect(autoSaveRes.data?.workflow?.chatConfig?.welcomeText).toBe('hello updated');
    expect(autoSaveRes.data?.workflow?.chatConfig?.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-tts'
    });

    // 3. 回查同一自动草稿 _id：欢迎语已更新，且原 future_tts 未被覆盖成 none。
    const persistedDraft = await findOneAppVersionDoc({ _id: autoSaveDraft._id });
    expect(persistedDraft?.chatConfig).toMatchObject({
      welcomeText: 'hello updated',
      ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
    });

    // 4. 正式发布同样保留未修改的 future_tts；仅当显式切换到 web/model 时覆盖。
    const publishKeepRes = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: workflowNodes,
        edges: [],
        chatConfig: {
          ...detailRes.data.chatConfig,
          welcomeText: 'hello published',
          welcomeConfig: {
            ...detailRes.data.chatConfig.welcomeConfig,
            welcomeText: 'hello published'
          }
        },
        autoSave: false,
        isPublish: true,
        versionName: 'v-keep-future-tts'
      }
    });
    expect(publishKeepRes.code, JSON.stringify(publishKeepRes)).toBe(200);
    const publishedDoc = await findOneAppVersionDoc({ appId, versionName: 'v-keep-future-tts' });
    expect(publishedDoc?.chatConfig).toMatchObject({
      welcomeText: 'hello published',
      ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
    });

    const explicitWebRes = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: workflowNodes,
        edges: [],
        chatConfig: {
          welcomeText: 'hello web tts',
          ttsConfig: { type: 'web' }
        },
        autoSave: true,
        isPublish: false
      }
    });
    expect(explicitWebRes.code, JSON.stringify(explicitWebRes)).toBe(200);
    const switchedDraft = await findOneAppVersionDoc({ _id: autoSaveDraft._id });
    expect(switchedDraft?.chatConfig?.ttsConfig).toEqual({ type: 'web' });
  });
});
