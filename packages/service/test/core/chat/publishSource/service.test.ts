import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { getFakeUsers } from '@test/datas/users';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  countChatDocs,
  findChatDocs,
  findOneChatDoc,
  insertChatDoc,
  insertRawChatDocs,
  updateOneChatDoc
} from '@test/utils/chatFixture';
import { getOutLinkCollection } from '@test/utils/outLinkFixture';
import { getChatPublishSourceNames } from '@fastgpt/service/core/chat/publishSource/entity';
import {
  extendChatPublishSources,
  updateChatPublishSource
} from '@fastgpt/service/core/chat/publishSource/service';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { buildChatPublishSourceFilter } from '@fastgpt/global/core/chat/publishSource/utils';

const oid = () => new Types.ObjectId().toString();
const chatRepoOverrides = vi.hoisted<Partial<ChatRepository>>(() => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
});
let scope: { teamId: string; tmbId: string; sourceId: string; sourceType: ChatSourceTypeEnum };
const chatId = 'publish-source-test';

beforeEach(() => {
  resetDalRepoOverrides(chatRepoOverrides);
  scope = { teamId: oid(), tmbId: oid(), sourceId: oid(), sourceType: ChatSourceTypeEnum.app };
});

afterEach(() => {
  resetDalRepoOverrides(chatRepoOverrides);
});

describe('updateChatPublishSource', () => {
  it('新运行的未知来源可正常保存，并清除无归属的渠道 ID 和名称', async () => {
    await updateChatPublishSource({
      ...scope,
      chatId,
      source: 'future',
      publishSource: { type: ChatSourceEnum.unknown, id: oid() },
      sourceName: '无法确认的渠道'
    });
    const chat = await findOneChatDoc({ chatId });
    expect(chat).toMatchObject({ source: 'unknown', publishSource: { type: 'unknown' } });
    expect(chat?.publishSource).not.toHaveProperty('id');
    expect(chat).not.toHaveProperty('sourceName');
  });

  it('创建并整体替换最新来源，内部入口清除旧渠道和名称', async () => {
    const id = oid();
    await updateChatPublishSource({
      ...scope,
      chatId,
      source: 'api',
      publishSource: { type: ChatSourceEnum.api, id },
      sourceName: '后台'
    });
    let chat = await findOneChatDoc({ chatId });
    expect(String(chat?.publishSource?.id)).toBe(id);
    expect(chat?.sourceName).toBe('后台');
    expect(chat?.publishSource).not.toHaveProperty('_id');
    await updateChatPublishSource({ ...scope, chatId, source: 'online' });
    chat = await findOneChatDoc({ chatId });
    expect(chat?.publishSource).toEqual({ type: 'online' });
    expect(chat).not.toHaveProperty('sourceName');
    expect(chat).not.toHaveProperty('shareId');
    expect(chat).not.toHaveProperty('outLinkUid');
  });

  it('API 使用者在写入前再次校验，错误用户不改归属及来源', async () => {
    const params = {
      ...scope,
      chatId,
      source: 'api',
      outLinkUid: 'u1',
      publishSource: { type: ChatSourceEnum.api, id: oid() }
    };
    await updateChatPublishSource(params);
    const before = await findOneChatDoc({ chatId });
    for (const outLinkUid of ['u2', undefined, '']) {
      await expect(updateChatPublishSource({ ...params, outLinkUid })).rejects.toBe(
        ChatErrEnum.unAuthChat
      );
      expect(await findOneChatDoc({ chatId })).toEqual(before);
    }
    await expect(updateChatPublishSource({ ...scope, chatId, source: 'online' })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    expect(await findOneChatDoc({ chatId })).toEqual(before);
    await updateChatPublishSource({
      ...params,
      publishSource: { type: ChatSourceEnum.api, id: oid() }
    });
    expect((await findOneChatDoc({ chatId }))?.outLinkUid).toBe('u1');
  });

  it('默认身份可继续使用空值，但不能中途绑定外部用户', async () => {
    const params = {
      ...scope,
      chatId,
      source: 'api',
      publishSource: { type: ChatSourceEnum.api, id: oid() }
    };
    await updateChatPublishSource(params);
    await updateChatPublishSource({ ...params, outLinkUid: '' });
    await updateChatPublishSource(params);
    const before = await findOneChatDoc({ chatId });
    await expect(updateChatPublishSource({ ...params, outLinkUid: 'u1' })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    expect(await findOneChatDoc({ chatId })).toEqual(before);
  });

  it('默认身份在读取后被其他请求绑定时，不覆盖并按新快照拒绝', async () => {
    const params = {
      ...scope,
      chatId,
      source: 'api',
      publishSource: { type: ChatSourceEnum.api, id: oid() }
    };
    await updateChatPublishSource(params);
    chatRepoOverrides.compareAndSetPublishSource = vi.fn().mockImplementationOnce(async (input) => {
      await updateOneChatDoc({ chatId }, { $set: { outLinkUid: 'winner' } });
      resetDalRepoOverrides(chatRepoOverrides);
      return injectRepo(ChatRepoToken).compareAndSetPublishSource(input);
    });
    try {
      await expect(updateChatPublishSource(params)).rejects.toBe(ChatErrEnum.unAuthChat);
      expect((await findOneChatDoc({ chatId }))?.outLinkUid).toBe('winner');
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }
  });

  it('分享渠道只按新来源比较，缺字段仍校验 UID 且不写旧 shareId', async () => {
    const id = oid();
    const params = {
      ...scope,
      chatId,
      source: 'share',
      outLinkUid: 'u1',
      publishSource: { type: ChatSourceEnum.share, id }
    };
    await insertChatDoc({
      ...scope,
      appId: scope.sourceId,
      chatId,
      source: 'share',
      outLinkUid: 'u1'
    });
    await expect(updateChatPublishSource({ ...params, outLinkUid: 'u2' })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    await updateChatPublishSource(params);
    const migrated = await findOneChatDoc({ chatId });
    expect(migrated).not.toHaveProperty('shareId');
    expect(String(migrated?.publishSource?.id)).toBe(id);
    await expect(updateChatPublishSource({ ...params, outLinkUid: 'u2' })).rejects.toBe(
      ChatErrEnum.unAuthChat
    );
    await expect(
      updateChatPublishSource({
        ...params,
        publishSource: { type: ChatSourceEnum.share, id: oid() }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    await updateChatPublishSource({
      ...scope,
      chatId,
      source: 'api',
      outLinkUid: 'u1',
      publishSource: { type: ChatSourceEnum.api, id: oid() }
    });
    await expect(updateChatPublishSource(params)).rejects.toBe(ChatErrEnum.unAuthChat);
  });

  it.each([
    ['same', 'mcp', true, true],
    ['other-key', 'mcp', true, false],
    ['other-type', 'api', true, false],
    ['missing-id', 'mcp', false, true],
    ['missing-type', undefined, true, true],
    ['missing-source', undefined, false, true]
  ] as const)('MCP 已有会话来源边界：%s', async (name, type, hasId, allowed) => {
    const id = oid();
    const previous = {
      ...(type ? { type } : {}),
      ...(hasId ? { id: new Types.ObjectId(name === 'other-key' ? oid() : id) } : {})
    };
    await insertRawChatDocs([
      {
        appId: new Types.ObjectId(scope.sourceId),
        sourceType: scope.sourceType,
        teamId: new Types.ObjectId(scope.teamId),
        tmbId: new Types.ObjectId(scope.tmbId),
        chatId,
        source: 'mcp',
        ...(name === 'missing-source' ? {} : { publishSource: previous })
      }
    ]);
    const call = () =>
      updateChatPublishSource({
        ...scope,
        chatId,
        source: 'mcp',
        publishSource: { type: ChatSourceEnum.mcp, id }
      });
    if (allowed) {
      await call();
      expect(String((await findOneChatDoc({ chatId }))?.publishSource?.id)).toBe(id);
    } else {
      await expect(call()).rejects.toBe(ChatErrEnum.unAuthChat);
      expect((await findOneChatDoc({ chatId }))?.publishSource).toEqual(previous);
    }
  });

  it('拒绝跨团队记录，不按未命中更新创建新会话', async () => {
    await updateChatPublishSource({ ...scope, chatId, source: 'online' });
    await expect(
      updateChatPublishSource({ ...scope, teamId: oid(), chatId, source: 'online' })
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(await countChatDocs({ chatId })).toBe(1);
  });

  it('来源快照条件未命中时重读，重试耗尽后保持原来源', async () => {
    const id = oid();
    const params = {
      ...scope,
      chatId,
      source: 'mcp',
      publishSource: { type: ChatSourceEnum.mcp, id }
    };
    await updateChatPublishSource(params);
    const write = vi.fn().mockResolvedValue(false);
    chatRepoOverrides.compareAndSetPublishSource = write;
    try {
      await expect(updateChatPublishSource(params)).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(write).toHaveBeenCalledTimes(3);
      expect(write.mock.calls[0]?.[0]?.data).toMatchObject({
        guardMode: 'publishSourceAndUser',
        expectedPublishSource: { type: ChatSourceEnum.mcp, id }
      });
      expect(String((await findOneChatDoc({ chatId }))?.publishSource?.id)).toBe(id);
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }
  });

  it('创建唯一键竞争后重读，并透传非唯一键的存储错误', async () => {
    await updateChatPublishSource({ ...scope, chatId, source: 'online' });
    chatRepoOverrides.findPublishSourceGuardBySourceChatId = vi
      .fn()
      .mockImplementationOnce(async () => {
        resetDalRepoOverrides(chatRepoOverrides);
        return null;
      });
    await updateChatPublishSource({ ...scope, chatId, source: 'test' });
    resetDalRepoOverrides(chatRepoOverrides);
    const error = new Error('write failed');
    chatRepoOverrides.createPublishSourceChat = vi.fn().mockRejectedValueOnce(error);
    try {
      await expect(
        updateChatPublishSource({ ...scope, chatId: 'new-failed', source: 'online' })
      ).rejects.toBe(error);
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
    }
  });

  it('仅对 test 来源在创建与更新时同步 appSandboxEnabled 且保留其他 metadata 字段', async () => {
    await updateChatPublishSource({
      ...scope,
      chatId,
      source: ChatSourceEnum.test,
      appSandboxEnabled: true
    });
    expect((await findOneChatDoc({ chatId }))?.metadata).toEqual({
      [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true
    });

    await updateOneChatDoc({ chatId }, { $set: { 'metadata.custom': 'keep' } });
    await updateChatPublishSource({
      ...scope,
      chatId,
      source: ChatSourceEnum.test,
      appSandboxEnabled: false
    });
    expect((await findOneChatDoc({ chatId }))?.metadata).toEqual({
      [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: false,
      custom: 'keep'
    });

    await updateChatPublishSource({
      ...scope,
      chatId: 'online-chat',
      source: ChatSourceEnum.online,
      appSandboxEnabled: true
    });
    expect((await findOneChatDoc({ chatId: 'online-chat' }))?.metadata).toBeUndefined();
  });

  it('三态租约复核：lost 立即拒绝、unconfirmed 拒覆未终结他轮、owned 首轮允许接管遗留未终结会话', async () => {
    const base = { ...scope, chatId: 'gen-ownership-3state', source: ChatSourceEnum.online };
    const readGenRunId = async () =>
      (await injectRepo(ChatRepoToken).findGenerationStateBySourceChatId?.(base))?.genRunId;
    await updateChatPublishSource({ ...base, genRunId: 'run-abandoned' });
    for (const ownership of ['lost', 'unconfirmed'] as const) {
      await expect(
        updateChatPublishSource({
          ...base,
          genRunId: `run-${ownership}`,
          verifyOwnership: () => ownership
        })
      ).rejects.toBe(ChatErrEnum.chatIsGenerating);
    }
    expect(await readGenRunId()).toBe('run-abandoned');
    await updateChatPublishSource({
      ...base,
      genRunId: 'run-takeover',
      verifyOwnership: () => 'owned'
    });
    expect(await readGenRunId()).toBe('run-takeover');
  });
});

describe('extendChatPublishSources', () => {
  it('按渠道批量关联当前名称，遵守团队和资源归属并兼容旧名', async () => {
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const key = await openApiRepo.create({
      data: {
        type: ApiKeyTypeEnum.app,
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        apiKey: 'test-credential',
        name: '改名后的后台',
        appId: oid()
      }
    });
    const foreign = await openApiRepo.create({
      data: {
        type: ApiKeyTypeEnum.personal,
        teamId: oid(),
        tmbId: oid(),
        apiKey: 'foreign-credential',
        name: '不可泄漏'
      }
    });
    const mcp = await injectRepo(McpKeyRepoToken).create({
      data: {
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        name: '工具',
        apps: [{ appId: scope.sourceId, toolName: 'probe', description: 'probe' }]
      }
    });
    const share = await injectRepo(OutLinkRepoToken).create({
      data: {
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        appId: scope.sourceId,
        type: PublishChannelEnum.share,
        shareId: 'public',
        name: '官网'
      }
    });
    const list = [
      { publishSource: { type: ChatSourceEnum.api, id: String(key._id) }, sourceName: '旧后台' },
      { publishSource: { type: ChatSourceEnum.mcp, id: String(mcp._id) } },
      { publishSource: { type: ChatSourceEnum.share, id: String(share._id) } },
      {
        publishSource: { type: ChatSourceEnum.api, id: String(foreign._id) },
        sourceName: '历史名'
      },
      { publishSource: { type: ChatSourceEnum.api, id: oid() }, sourceName: ' ' },
      { sourceName: ' 旧接口名 ' },
      {}
    ];
    const rows = await extendChatPublishSources({
      list,
      teamId: scope.teamId,
      appId: scope.sourceId
    });
    expect(rows.map((r) => r.publishSource?.name)).toEqual([
      '改名后的后台',
      '工具',
      '官网',
      '历史名',
      undefined,
      '旧接口名',
      undefined
    ]);
    expect(rows[5].publishSource).toEqual({ type: 'unknown', name: '旧接口名' });
    expect(rows[6].publishSource).toEqual({ type: 'unknown' });
    expect(JSON.stringify(rows)).not.toContain('credential');
    const otherApp = await extendChatPublishSources({ list, teamId: scope.teamId, appId: oid() });
    expect(otherApp[0].publishSource?.name).toBe('改名后的后台');
    expect(otherApp[1].publishSource?.name).toBeUndefined();
    expect(otherApp[2].publishSource?.name).toBeUndefined();
    expect(
      await extendChatPublishSources({ list: [], teamId: scope.teamId, appId: scope.sourceId })
    ).toEqual([]);
  });

  it('忽略未知历史渠道类型的外链记录，不映射为 online 且回退历史 sourceName', async () => {
    const legacyOutLinkId = new Types.ObjectId();
    await getOutLinkCollection().insertOne({
      _id: legacyOutLinkId,
      teamId: new Types.ObjectId(scope.teamId),
      tmbId: new Types.ObjectId(scope.tmbId),
      appId: new Types.ObjectId(scope.sourceId),
      type: 'legacy_custom_channel',
      shareId: 'legacy-unknown-channel',
      name: '不该误匹配为 online 的渠道'
    });

    const names = await getChatPublishSourceNames({
      teamId: scope.teamId,
      appId: scope.sourceId,
      sources: [{ type: ChatSourceEnum.share, id: String(legacyOutLinkId) }]
    });
    expect(names.size).toBe(0);

    const rows = await extendChatPublishSources({
      list: [
        {
          publishSource: { type: ChatSourceEnum.share, id: String(legacyOutLinkId) },
          sourceName: '保留历史名'
        }
      ],
      teamId: scope.teamId,
      appId: scope.sourceId
    });

    expect(rows[0].publishSource?.name).toBe('保留历史名');
  });
});

describe('来源查询兼容的 Mongo 语义', () => {
  it('新来源优先，缺字段回退旧值；省略筛选不过滤，空数组不返回记录', async () => {
    const id = new Types.ObjectId();
    const base = {
      teamId: new Types.ObjectId(scope.teamId),
      tmbId: new Types.ObjectId(scope.tmbId),
      appId: new Types.ObjectId(scope.sourceId),
      sourceType: scope.sourceType,
      source: 'api',
      outLinkUid: 'u1'
    };
    // 原生写入用于保留旧记录缺 type / null 的真实形态，不经过当前 Schema 修正。
    const records = [
      { chatId: 'new-share', publishSource: { type: 'share', id } },
      { chatId: 'legacy-api' },
      { chatId: 'legacy-share', source: 'share' },
      { chatId: 'type-only', publishSource: { type: 'share' } },
      { chatId: 'id-only', source: 'share', publishSource: { id } },
      { chatId: 'null-source', source: 'share', publishSource: null },
      { chatId: 'new-api', source: 'share', publishSource: { type: 'api', id } },
      { chatId: 'unknown', publishSource: { type: 'unknown' } },
      { chatId: 'future', publishSource: { type: 'future' } },
      { chatId: 'empty-type', publishSource: { type: '' } },
      { chatId: 'legacy-name', source: '历史渠道' },
      { chatId: 'missing-source', source: undefined },
      { chatId: 'null-legacy-source', source: null },
      { chatId: 'array-type', publishSource: { type: ['api'] } },
      { chatId: 'array-source', source: ['api'] }
    ];
    await insertRawChatDocs(records.map((record) => ({ ...base, ...record })));
    expect(
      (await findChatDocs(buildChatPublishSourceFilter(['share']))).map((c) => c.chatId).sort()
    ).toEqual(['id-only', 'legacy-share', 'new-share', 'null-source', 'type-only']);
    const unknownIds = [
      'unknown',
      'future',
      'empty-type',
      'legacy-name',
      'missing-source',
      'null-legacy-source',
      'array-type',
      'array-source'
    ];
    expect(
      (await findChatDocs(buildChatPublishSourceFilter(['unknown']))).map((c) => c.chatId).sort()
    ).toEqual(unknownIds.sort());
    expect(
      (await findChatDocs(buildChatPublishSourceFilter(['api', 'unknown'])))
        .map((c) => c.chatId)
        .sort()
    ).toEqual([...unknownIds, 'new-api', 'legacy-api'].sort());
    expect(
      (await findChatDocs(buildChatPublishSourceFilter(['api']))).map((c) => c.chatId).sort()
    ).toEqual(['legacy-api', 'new-api']);
    expect(await countChatDocs(buildChatPublishSourceFilter())).toBe(records.length);
    expect(await countChatDocs(buildChatPublishSourceFilter([]))).toBe(0);
  });

  it('真库 authChatTargetCrud 读取历史 source: ["api"] 会话不抛错且保留标题与变量', async () => {
    const { owner } = await getFakeUsers(1);
    const shareId = `legacy-array-source-${oid()}`;
    await injectRepo(OutLinkRepoToken).create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        appId: scope.sourceId,
        type: PublishChannelEnum.share,
        shareId,
        name: 'Legacy Array Source Share',
        allowAnonymous: true
      }
    });
    await insertRawChatDocs([
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId),
        appId: new Types.ObjectId(scope.sourceId),
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'legacy-array-source-auth',
        source: ['api'],
        title: '历史数组渠道会话',
        variables: { city: 'Hangzhou' },
        outLinkUid: 'guest-array-source'
      }
    ]);

    const authRes = await authChatTargetCrud({
      req: { headers: {} } as any,
      authToken: true,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: scope.sourceId,
      chatId: 'legacy-array-source-auth',
      outLinkAuthData: {
        shareId,
        outLinkUid: 'guest-array-source'
      }
    });

    expect(authRes.uid).toBe('guest-array-source');
    expect(authRes.chat).toMatchObject({
      chatId: 'legacy-array-source-auth',
      title: '历史数组渠道会话',
      variables: { city: 'Hangzhou' }
    });
    expect(authRes.chat?.source).toBeUndefined();
  });
});
