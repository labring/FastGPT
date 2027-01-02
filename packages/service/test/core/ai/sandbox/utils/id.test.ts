import { describe, expect, it } from 'vitest';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SANDBOX_USER_ID_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  getSandboxUserId,
  getStoredChatSandboxUserId,
  ISOLATED_SANDBOX_USER_ID_RE,
  isSandboxChannelChatSource,
  resolveAppApiKeySandboxUserId,
  resolveAppSandboxUserId,
  resolveShareSandboxUserId
} from '@fastgpt/service/core/ai/sandbox/utils/id';

describe('resolveAppSandboxUserId', () => {
  const memberTmbId = '507f1f77bcf86cd799439011';
  const [appId, otherAppId, outLinkId, otherOutLinkId] = [
    '507f1f77bcf86cd799439012',
    '507f1f77bcf86cd799439013',
    '507f1f77bcf86cd799439014',
    '507f1f77bcf86cd799439015'
  ];

  it('isolates member, channel, outlink, and appApiKey namespaces with <=43 char colon-prefixed hashes', () => {
    const r = resolveAppSandboxUserId;
    const ch = (o: Omit<Extract<Parameters<typeof r>[0], { type: 'channel' }>, 'type'>) =>
      r({ type: 'channel', ...o });
    const ol = (o: Omit<Extract<Parameters<typeof r>[0], { type: 'outlink' }>, 'type'>) =>
      r({ type: 'outlink', ...o });
    const ak = resolveAppApiKeySandboxUserId;
    expect(r({ type: 'member', tmbId: memberTmbId.toUpperCase() })).toBe(memberTmbId);

    const channelA = ch({ appId, outLinkId, uid: memberTmbId });
    const channelB = ch({ appId, outLinkId: otherOutLinkId, uid: ` ${memberTmbId} ` });
    const channelOtherApp = ch({ appId: otherAppId, outLinkId, uid: memberTmbId });
    const channelAnon = ch({ appId, outLinkId, uid: '   ' });
    const channelAnonOther = ch({ appId, outLinkId: otherOutLinkId });
    const outlinkUid = ol({ outLinkId, uid: memberTmbId });
    const outlinkAnon = ol({ outLinkId });
    const customA = ak({ appId, customUid: memberTmbId });
    const customOther = ak({ appId: otherAppId, customUid: memberTmbId });
    const defApp = ak({ appId });

    for (const id of [channelA, channelAnon, outlinkUid, outlinkAnon, customA, defApp]) {
      expect(id.length).toBeLessThanOrEqual(43);
      expect(id).toContain(':');
      expect(id).not.toBe(memberTmbId);
      expect(ISOLATED_SANDBOX_USER_ID_RE.test(id)).toBe(true);
    }
    expect(ISOLATED_SANDBOX_USER_ID_RE.test(memberTmbId)).toBe(false);
    expect(ISOLATED_SANDBOX_USER_ID_RE.test('ou_feishu_1')).toBe(false);
    expect(isSandboxChannelChatSource(ChatSourceEnum.feishu)).toBe(true);
    expect(isSandboxChannelChatSource(ChatSourceEnum.dingtalk)).toBe(true);
    expect(isSandboxChannelChatSource('team')).toBe(false);
    expect(isSandboxChannelChatSource('客服链接')).toBe(false);
    expect(channelA).toMatch(/^channel:[a-f0-9]{32}$/);
    expect(channelA).toBe(channelB);
    expect([channelOtherApp, outlinkUid, customA, channelAnon]).not.toContain(channelA);
    expect(channelAnon).toMatch(/^channel:[a-f0-9]{32}$/);
    expect(channelAnon).toBe(ch({ appId, outLinkId }));
    expect([channelAnonOther, outlinkAnon]).not.toContain(channelAnon);
    expect(outlinkUid).toMatch(/^outlink:[a-f0-9]{32}$/);
    expect(outlinkAnon).toBe(ol({ outLinkId, uid: 'anonymous' }));
    expect(outlinkUid).not.toBe(ol({ outLinkId: otherOutLinkId, uid: memberTmbId }));
    expect(customA).toMatch(/^app-apikey:[a-f0-9]{32}$/);
    expect([customOther, outlinkUid, defApp]).not.toContain(customA);
    expect(defApp).toMatch(/^app-apikey:[a-f0-9]{32}$/);
    expect(defApp).toBe(ak({ appId, customUid: '' }));
    expect([ak({ appId: otherAppId }), ak({ appId, customUid: 'default' })]).not.toContain(defApp);

    const shareArgs = { tmbId: memberTmbId, outLinkId, uid: memberTmbId };
    expect(resolveShareSandboxUserId({ ...shareArgs, hasVerifiedMember: true })).toBe(memberTmbId);
    expect(resolveShareSandboxUserId({ ...shareArgs, hasVerifiedMember: false })).toBe(outlinkUid);
    const SB = SANDBOX_USER_ID_CHAT_METADATA_KEY;
    expect(getStoredChatSandboxUserId({ [SB]: outlinkUid })).toBe(outlinkUid);
    expect(getStoredChatSandboxUserId({ [SB]: '' })).toBeUndefined();
    expect(getStoredChatSandboxUserId(null)).toBeUndefined();

    const invalidCases: Array<[Parameters<typeof r>[0], string]> = [
      [{ type: 'member', tmbId: '' }, 'tmbId is required'],
      [{ type: 'channel', appId: '', uid: 'ou_1' }, 'appId is required'],
      [{ type: 'channel', appId, uid: '' }, 'outLinkId is required'],
      [{ type: 'outlink', outLinkId: '' }, 'outLinkId is required'],
      [{ type: 'appApiKey', appId: '' }, 'appId is required']
    ];
    for (const [input, msg] of invalidCases) {
      expect(() => r(input)).toThrow(msg);
    }
  });
});

describe('sandbox v2 identity', () => {
  it('normalizes the logical user by source type', () => {
    expect(
      getSandboxUserId({
        sourceType: ChatSourceTypeEnum.app,
        userId: 'user-1'
      })
    ).toBe('user-1');
    expect(
      getSandboxUserId({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        userId: 'user-1'
      })
    ).toBe('user-1');
    expect(
      getSandboxUserId({
        sourceType: ChatSourceTypeEnum.skillEdit,
        userId: 'request-user'
      })
    ).toBe(ChatSourceTypeEnum.skillEdit);
    expect(() =>
      getSandboxUserId({
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        userId: 'user-1'
      })
    ).toThrow('does not support sandbox identity');
  });

  it('uses a separate physical identity for Workflow Builder', async () => {
    const { getRunningSandboxId } = await import('@fastgpt/service/core/ai/sandbox/utils/id');
    const appSandboxId = getRunningSandboxId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1'
    });
    const builderSandboxId = getRunningSandboxId({
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: 'app-1',
      userId: 'user-1'
    });

    expect(appSandboxId).toMatch(/^app-[a-f0-9]{16}$/);
    expect(builderSandboxId).toMatch(/^workflowbuilder-[a-f0-9]{16}$/);
    expect(builderSandboxId).not.toBe(appSandboxId);
  });
});
