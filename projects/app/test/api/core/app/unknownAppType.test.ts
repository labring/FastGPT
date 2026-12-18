import { describe, expect, it } from 'vitest';
import updateHandler from '@/pages/api/core/app/update';
import listV2Handler from '@/pages/api/core/app/listV2';
import detailHandler from '@/pages/api/core/app/detail';
import publishHandler from '@/pages/api/core/app/version/publish';
import chatInitHandler from '@/pages/api/core/chat/init';
import { onCreateApp } from '@/pages/api/core/app/create';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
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
  InitChatQueryType,
  InitChatResponseType
} from '@fastgpt/global/openapi/core/chat/controler/api';
import { findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { findOneAppVersionDoc, updateManyAppVersionDocs } from '@test/utils/appVersionFixture';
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
    expect(badTypeBodyRes.error).toBeDefined();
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
    expect(publishBadTtsRes.error).toBeDefined();
  });
});
