import { describe, expect, it } from 'vitest';
import updateHandler from '@/pages/api/core/app/update';
import listV2Handler from '@/pages/api/core/app/listV2';
import detailHandler from '@/pages/api/core/app/detail';
import publishHandler from '@/pages/api/core/app/version/publish';
import chatInitHandler from '@/pages/api/core/chat/init';
import { onCreateApp } from '@/pages/api/core/app/create';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ContentTypes } from '@fastgpt/global/core/workflow/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  normalizeAppVersionWorkflow,
  normalizeAppWorkflowForWrite
} from '@fastgpt/service/core/app/version/controller';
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
  countAppVersionDocs,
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

    // 1. 读详情返回降级后的 none，并携带实际载入的 versionId。
    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId }
    });
    expect(detailRes.code).toBe(200);
    expect(detailRes.data.versionId).toBe(String(autoSaveDraft._id));
    expect(detailRes.data.chatConfig.ttsConfig).toEqual({
      type: 'none',
      model: 'legacy-tts'
    });

    // 2. 编辑器仅改欢迎语并携带载入的 sourceVersionId 提交 autoSave=true（回显 ttsConfig.type='none'）。
    const autoSaveRes = await Call<PublishAppBodyType, PublishAppQueryType, PublishAppResponseType>(
      publishHandler,
      {
        auth: owner,
        query: { appId },
        body: {
          nodes: workflowNodes,
          edges: [],
          sourceVersionId: detailRes.data.versionId,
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
    expect(autoSaveRes.data?.workflow?.versionId).toBe(String(autoSaveDraft._id));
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

    // 4. 正式发布携带同一 sourceVersionId 保留未修改的 future_tts；仅当显式切换到 web/model 时覆盖。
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
        sourceVersionId: detailRes.data.versionId,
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
        sourceVersionId: detailRes.data.versionId,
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

  it('uses loaded sourceVersionId for DB-3/DB-4 published-vs-draft divergence and rejects ambiguous legacy saves', async () => {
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

    // === DB-3：正式版 none + 较新草稿 future_tts(draft-only) ===
    const appIdDb3 = await onCreateApp({
      name: 'DB3 Published None Draft Future',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      chatConfig: { welcomeText: 'pub-v1', ttsConfig: { type: 'none' } }
    });
    const db3PublishedV1 = await findOneAppVersionDoc({ appId: appIdDb3, isPublish: true });
    expect(db3PublishedV1).toBeTruthy();

    const db3Draft = await createAppVersionDoc({
      appId: appIdDb3,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      isAutoSave: true,
      isPublish: false,
      versionName: 'app:auto_save',
      time: new Date(Date.now() + 2000),
      chatConfig: {
        welcomeText: 'draft-v1',
        ttsConfig: { type: 'future_tts', model: 'draft-only' }
      }
    });

    // 以 version=published 打开正式版
    const db3Detail = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId: appIdDb3, version: 'published' }
    });
    expect(db3Detail.code).toBe(200);
    expect(db3Detail.data.versionId).toBe(String(db3PublishedV1!._id));

    // 旧客户端省略 sourceVersionId 且正式版与草稿存在未知 TTS 分歧 -> 必须拒绝覆盖并保留原版本数量
    const db3CountBefore = await countAppVersionDocs({ appId: appIdDb3 });
    const db3AmbiguousRes = await Call(publishHandler, {
      auth: owner,
      query: { appId: appIdDb3 },
      body: {
        nodes: workflowNodes,
        edges: [],
        chatConfig: { welcomeText: 'ambiguous-save', ttsConfig: { type: 'none' } },
        autoSave: false,
        isPublish: true,
        versionName: 'should-not-create'
      }
    });
    expect(db3AmbiguousRes.code).toBe(500);
    expect(db3AmbiguousRes.error).toBe('app:version_source_reload_tip');
    expect(await countAppVersionDocs({ appId: appIdDb3 })).toBe(db3CountBefore);

    // 传入不存在/跨应用的 sourceVersionId 且存在未知 TTS 风险 -> 同样拒绝
    const db3ForeignSourceRes = await Call(publishHandler, {
      auth: owner,
      query: { appId: appIdDb3 },
      body: {
        nodes: workflowNodes,
        edges: [],
        sourceVersionId: createEntityId(),
        chatConfig: { welcomeText: 'foreign-source', ttsConfig: { type: 'none' } },
        autoSave: false,
        isPublish: true,
        versionName: 'should-not-create-foreign'
      }
    });
    expect(db3ForeignSourceRes.code).toBe(500);
    expect(db3ForeignSourceRes.error).toBe('app:version_source_reload_tip');
    expect(await countAppVersionDocs({ appId: appIdDb3 })).toBe(db3CountBefore);

    // 携带实际载入的正式版 sourceVersionId 发布 -> 新正式版保持 none，不串入草稿的 future_tts / draft-only
    const db3PublishRes = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId: appIdDb3 },
      body: {
        nodes: workflowNodes,
        edges: [],
        sourceVersionId: db3Detail.data.versionId,
        chatConfig: {
          ...db3Detail.data.chatConfig,
          welcomeText: 'pub-v2',
          welcomeConfig: {
            ...db3Detail.data.chatConfig.welcomeConfig,
            welcomeText: 'pub-v2'
          }
        },
        autoSave: false,
        isPublish: true,
        versionName: 'db3-pub-v2'
      }
    });
    expect(db3PublishRes.code, JSON.stringify(db3PublishRes)).toBe(200);
    const db3PublishedV2 = await findOneAppVersionDoc({
      appId: appIdDb3,
      versionName: 'db3-pub-v2'
    });
    expect(db3PublishedV2?.chatConfig).toMatchObject({
      welcomeText: 'pub-v2',
      ttsConfig: { type: 'none' }
    });
    expect(db3PublishedV2?.chatConfig?.ttsConfig?.model).toBeUndefined();
    // 原草稿保持未发布状态与原 future_tts 不受影响
    expect((await findOneAppVersionDoc({ _id: db3Draft._id }))?.chatConfig?.ttsConfig).toEqual({
      type: 'future_tts',
      model: 'draft-only'
    });

    // === DB-4：正式版 future_tts(published-only) + 较新草稿 none ===
    const appIdDb4 = await onCreateApp({
      name: 'DB4 Published Future Draft None',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      chatConfig: { welcomeText: 'pub-v1' }
    });
    await updateManyAppVersionDocs(
      { appId: appIdDb4 },
      {
        $set: {
          chatConfig: {
            welcomeText: 'pub-v1',
            ttsConfig: { type: 'future_tts', model: 'published-only' }
          }
        }
      }
    );
    const db4PublishedV1 = await findOneAppVersionDoc({ appId: appIdDb4, isPublish: true });
    expect(db4PublishedV1).toBeTruthy();

    // 单一版本（无分歧草稿）时，旧客户端省略 sourceVersionId 也可安全保留 future_tts
    const singleVersionLegacySave = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId: appIdDb4 },
      body: {
        nodes: workflowNodes,
        edges: [],
        chatConfig: {
          welcomeText: 'pub-v1-legacy-client',
          welcomeConfig: { welcomeText: 'pub-v1-legacy-client' },
          ttsConfig: { type: 'none' }
        },
        autoSave: false,
        isPublish: true,
        versionName: 'db4-single-legacy'
      }
    });
    expect(singleVersionLegacySave.code, JSON.stringify(singleVersionLegacySave)).toBe(200);
    const db4SingleLegacyDoc = await findOneAppVersionDoc({
      appId: appIdDb4,
      versionName: 'db4-single-legacy'
    });
    expect(db4SingleLegacyDoc?.chatConfig).toMatchObject({
      welcomeText: 'pub-v1-legacy-client',
      ttsConfig: { type: 'future_tts', model: 'published-only' }
    });

    // 写入较新且 ttsConfig=none 的自动草稿，制造 DB-4 分歧
    const db4Draft = await createAppVersionDoc({
      appId: appIdDb4,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      isAutoSave: true,
      isPublish: false,
      versionName: 'app:auto_save',
      time: new Date(Date.now() + 2000),
      chatConfig: {
        welcomeText: 'draft-none',
        ttsConfig: { type: 'none' }
      }
    });

    const db4Detail = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId: appIdDb4, version: 'published' }
    });
    expect(db4Detail.code).toBe(200);
    expect(db4Detail.data.versionId).toBe(String(db4SingleLegacyDoc!._id));
    expect(db4Detail.data.chatConfig.ttsConfig).toEqual({
      type: 'none',
      model: 'published-only'
    });

    // 省略 sourceVersionId 在 DB-4 分歧状态下拒绝覆盖
    const db4AmbiguousRes = await Call(publishHandler, {
      auth: owner,
      query: { appId: appIdDb4 },
      body: {
        nodes: workflowNodes,
        edges: [],
        chatConfig: { welcomeText: 'db4-ambiguous', ttsConfig: { type: 'none' } },
        autoSave: false,
        isPublish: true,
        versionName: 'db4-should-not-create'
      }
    });
    expect(db4AmbiguousRes.code).toBe(500);
    expect(db4AmbiguousRes.error).toBe('app:version_source_reload_tip');

    // 携带正式版 sourceVersionId 发布 -> 新正式版保留 future_tts + published-only，不被草稿 none 冲掉
    const db4PublishRes = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId: appIdDb4 },
      body: {
        nodes: workflowNodes,
        edges: [],
        sourceVersionId: db4Detail.data.versionId,
        chatConfig: {
          ...db4Detail.data.chatConfig,
          welcomeText: 'pub-v2',
          welcomeConfig: {
            ...db4Detail.data.chatConfig.welcomeConfig,
            welcomeText: 'pub-v2'
          }
        },
        autoSave: false,
        isPublish: true,
        versionName: 'db4-pub-v2'
      }
    });
    expect(db4PublishRes.code, JSON.stringify(db4PublishRes)).toBe(200);
    const db4PublishedV2 = await findOneAppVersionDoc({
      appId: appIdDb4,
      versionName: 'db4-pub-v2'
    });
    expect(db4PublishedV2?.chatConfig).toMatchObject({
      welcomeText: 'pub-v2',
      ttsConfig: { type: 'future_tts', model: 'published-only' }
    });
    expect((await findOneAppVersionDoc({ _id: db4Draft._id }))?.chatConfig?.ttsConfig).toEqual({
      type: 'none'
    });
  });

  it('returns versionId without returnWorkflow so consecutive web -> none publishes do not restore V1 future_tts', async () => {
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
      name: 'Consecutive Publish VersionId App',
      intro: '',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: workflowNodes,
      edges: [],
      chatConfig: { welcomeText: 'v1' }
    });
    await updateManyAppVersionDocs(
      { appId },
      {
        $set: {
          chatConfig: {
            welcomeText: 'v1',
            ttsConfig: { type: 'future_tts', model: 'v1-only' }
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
    const v1Id = detailRes.data.versionId;
    expect(v1Id).toBeTruthy();

    // 1. 不传 returnWorkflow 显式切到 web 并发布 -> 响应仍返回新 versionId (V2)，无 workflow。
    const publishV2Res = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: workflowNodes,
        edges: [],
        sourceVersionId: v1Id,
        chatConfig: {
          welcomeText: 'v2-web',
          ttsConfig: { type: 'web' }
        },
        isPublish: true,
        versionName: 'v2-web'
      }
    });
    expect(publishV2Res.code, JSON.stringify(publishV2Res)).toBe(200);
    const v2Id = publishV2Res.data?.versionId;
    expect(v2Id).toBeTruthy();
    expect(v2Id).not.toBe(v1Id);
    expect(publishV2Res.data?.workflow).toBeUndefined();

    // 2. 同一会话推进 sourceVersionId 为 V2 后关闭播报（none）再发布 -> V3 落库为 none，不回恢复 V1 的 future_tts。
    const publishV3Res = await Call<
      PublishAppBodyType,
      PublishAppQueryType,
      PublishAppResponseType
    >(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: workflowNodes,
        edges: [],
        sourceVersionId: v2Id,
        chatConfig: {
          welcomeText: 'v3-none',
          ttsConfig: { type: 'none' }
        },
        isPublish: true,
        versionName: 'v3-none'
      }
    });
    expect(publishV3Res.code, JSON.stringify(publishV3Res)).toBe(200);
    const v3Id = publishV3Res.data?.versionId;
    expect(v3Id).toBeTruthy();
    expect(v3Id).not.toBe(v2Id);

    const v3Doc = await findOneAppVersionDoc({ _id: v3Id });
    expect(v3Doc?.chatConfig).toMatchObject({
      welcomeText: 'v3-none',
      ttsConfig: { type: 'none' }
    });
    expect(v3Doc?.chatConfig?.ttsConfig?.model).toBeUndefined();
  });

  it('degrades persisted future_tts together with unknown HTTP tool staticBody.type on read while rejecting graphql on write', async () => {
    const { owner } = await getFakeUsers(1);
    const validHttpToolRootNode = {
      nodeId: 'http-toolset-root',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      name: 'HTTP ToolSet',
      inputs: [],
      outputs: [],
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          toolList: [
            {
              name: 'jsonTool',
              description: 'Valid JSON tool',
              path: '/json',
              method: 'post',
              staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
            }
          ]
        }
      }
    };
    const appId = await onCreateApp({
      name: 'Combined TTS + HTTP ToolSet App',
      intro: '',
      type: AppTypeEnum.httpToolSet,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      nodes: [validHttpToolRootNode],
      edges: [],
      chatConfig: { welcomeText: 'http-v1' }
    });

    const mixedHttpToolRootNode = {
      ...validHttpToolRootNode,
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          toolList: [
            {
              name: 'jsonTool',
              description: 'Valid JSON tool',
              path: '/json',
              method: 'post',
              staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
            },
            {
              name: 'graphqlTool',
              description: 'Future GraphQL tool',
              path: '/graphql',
              method: 'post',
              staticBody: { type: 'graphql', content: '{ viewer { id } }' }
            }
          ]
        }
      }
    };

    // 直接向隔离 Mongo 写入同一版本同时含 future_tts 与混合 [json, graphql] HTTP 工具集节点。
    await updateManyAppVersionDocs(
      { appId },
      {
        $set: {
          nodes: [mixedHttpToolRootNode],
          chatConfig: {
            welcomeText: 'http-v1',
            ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
          }
        }
      }
    );

    const persistedVersion = await findOneAppVersionDoc({ appId });
    expect(persistedVersion).toBeTruthy();

    // 1. 服务端读归一化与 detail.ts 同时安全降级 future_tts -> none、graphql -> unknown，且保留合法兄弟 jsonTool。
    const normalizedRead = normalizeAppVersionWorkflow(
      { ...persistedVersion!, _id: String(persistedVersion!._id) },
      AppTypeEnum.httpToolSet
    );
    expect(normalizedRead.chatConfig.ttsConfig).toEqual({ type: 'none', model: 'legacy-tts' });
    const readToolSet = normalizedRead.nodes[0]?.toolConfig?.httpToolSet;
    expect(readToolSet && !('toolId' in readToolSet)).toBe(true);
    if (readToolSet && !('toolId' in readToolSet)) {
      expect(readToolSet.toolList).toMatchObject([
        { name: 'jsonTool', staticBody: { type: ContentTypes.json, content: '{"ok":true}' } },
        {
          name: 'graphqlTool',
          staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
        }
      ]);
    }

    const detailRes = await Call<
      Record<string, never>,
      GetAppDetailQueryType,
      GetAppDetailResponseType
    >(detailHandler, {
      auth: owner,
      query: { appId }
    });
    expect(detailRes.code, JSON.stringify(detailRes)).toBe(200);
    expect(detailRes.data.chatConfig.ttsConfig).toEqual({ type: 'none', model: 'legacy-tts' });
    const detailToolSet = detailRes.data.nodes[0]?.toolConfig?.httpToolSet;
    expect(detailToolSet && !('toolId' in detailToolSet)).toBe(true);
    if (detailToolSet && !('toolId' in detailToolSet)) {
      expect(detailToolSet.toolList).toMatchObject([
        { name: 'jsonTool', staticBody: { type: ContentTypes.json, content: '{"ok":true}' } },
        {
          name: 'graphqlTool',
          staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
        }
      ]);
    }

    // 2. 写路径（normalizeAppWorkflowForWrite 与 publish API）继续严格拒绝 staticBody.type='graphql'。
    expect(() =>
      normalizeAppWorkflowForWrite(
        {
          nodes: [mixedHttpToolRootNode],
          edges: [],
          chatConfig: { welcomeText: 'write-attempt' }
        },
        AppTypeEnum.httpToolSet
      )
    ).toThrow();

    const versionCountBefore = await countAppVersionDocs({ appId });
    const writeRejectRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [mixedHttpToolRootNode],
        edges: [],
        chatConfig: { welcomeText: 'write-attempt' },
        isPublish: true,
        versionName: 'should-reject-graphql'
      }
    });
    expect(writeRejectRes.code).toBe(500);
    expect(writeRejectRes.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(await countAppVersionDocs({ appId })).toBe(versionCountBefore);
  });
});
