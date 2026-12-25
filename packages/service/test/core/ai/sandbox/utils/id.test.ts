import { describe, expect, it } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  getRunningSandboxId,
  getSandboxUserId,
  resolveAppSandboxUserId,
  resolveShareSandboxUserId
} from '@fastgpt/service/core/ai/sandbox/utils/id';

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

  it('uses a separate physical identity for Workflow Builder', () => {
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

describe('resolveAppSandboxUserId', () => {
  const memberTmbId = '68ad85a7463006c963799a01';
  const appId = '68ad85a7463006c963799a10';
  const otherAppId = '68ad85a7463006c963799a11';
  const outLinkId = '68ad85a7463006c963799a20';
  const otherOutLinkId = '68ad85a7463006c963799a21';
  const apiKeyIdA = '68ad85a7463006c963799a30';
  const apiKeyIdB = '68ad85a7463006c963799a31';

  it('keeps bare normalized tmbId for internal members and personal keys without customUid', () => {
    expect(resolveAppSandboxUserId({ type: 'member', tmbId: memberTmbId.toUpperCase() })).toBe(
      memberTmbId
    );
    expect(
      resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId: apiKeyIdA
      })
    ).toBe(memberTmbId);
    expect(
      resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId: apiKeyIdA,
        customUid: ''
      })
    ).toBe(memberTmbId);
  });

  it('isolates share, channel, appApiKey and personalApiKey customUid namespaces from tmbId', () => {
    const shareUid = resolveAppSandboxUserId({
      type: 'share',
      outLinkId,
      outLinkUid: memberTmbId
    });
    const channelUid = resolveAppSandboxUserId({
      type: 'channel',
      outLinkId,
      chatUserId: memberTmbId
    });
    const channelAnonymousUid = resolveAppSandboxUserId({
      type: 'channel',
      outLinkId,
      chatUserId: ''
    });
    const appKeyCustomUidA = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId: apiKeyIdA,
      customUid: memberTmbId
    });
    const appKeyCustomUidB = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId: apiKeyIdB,
      customUid: memberTmbId
    });
    const otherAppKeyCustomUid = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId: otherAppId,
      apiKeyId: apiKeyIdA,
      customUid: memberTmbId
    });
    const appKeyDefaultA = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId: apiKeyIdA
    });
    const appKeyDefaultB = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId,
      apiKeyId: apiKeyIdB
    });
    const personalKeyCustomUid = resolveAppSandboxUserId({
      type: 'personalApiKey',
      tmbId: memberTmbId,
      apiKeyId: apiKeyIdA,
      customUid: memberTmbId
    });

    expect(shareUid).toMatch(/^share:[a-f0-9]{32}$/);
    expect(channelUid).toMatch(/^channel:[a-f0-9]{32}$/);
    expect(channelAnonymousUid).toMatch(/^channel:[a-f0-9]{32}$/);
    expect(appKeyCustomUidA).toMatch(/^app-apikey:[a-f0-9]{32}$/);
    expect(appKeyDefaultA).toMatch(/^apikey:[a-f0-9]{32}$/);
    expect(personalKeyCustomUid).toMatch(/^apikey:[a-f0-9]{32}$/);

    // App API Key + customUid 按 appId 锚定以支持同应用 Key 轮换连续性，跨应用严格隔离。
    expect(appKeyCustomUidA).toBe(appKeyCustomUidB);
    expect(appKeyCustomUidA).not.toBe(otherAppKeyCustomUid);
    // 无 customUid 的单应用 Key 按 apiKeyId 隔离，绝不回落成员 tmbId。
    expect(appKeyDefaultA).not.toBe(appKeyDefaultB);
    // 跨 outLinkId 与 "" vs "default" 隔离，且 resolveShareSandboxUserId 按 hasVerifiedMember 切换平面。
    expect(
      resolveAppSandboxUserId({ type: 'share', outLinkId: otherOutLinkId, outLinkUid: memberTmbId })
    ).not.toBe(shareUid);
    expect(
      resolveAppSandboxUserId({
        type: 'channel',
        outLinkId: otherOutLinkId,
        chatUserId: memberTmbId
      })
    ).not.toBe(channelUid);
    expect(
      resolveAppSandboxUserId({ type: 'appApiKey', appId, apiKeyId: apiKeyIdA, customUid: '' })
    ).toBe(appKeyDefaultA);
    expect(
      resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        apiKeyId: apiKeyIdA,
        customUid: 'default'
      })
    ).not.toBe(appKeyDefaultA);
    expect(
      resolveShareSandboxUserId({
        hasVerifiedMember: true,
        tmbId: memberTmbId,
        outLinkId,
        outLinkUid: 'ignored'
      })
    ).toBe(memberTmbId);
    expect(
      resolveShareSandboxUserId({
        hasVerifiedMember: false,
        tmbId: memberTmbId,
        outLinkId,
        outLinkUid: memberTmbId
      })
    ).toBe(shareUid);

    const allIsolated = [
      shareUid,
      channelUid,
      channelAnonymousUid,
      appKeyCustomUidA,
      appKeyDefaultA,
      personalKeyCustomUid
    ];
    for (const resolved of allIsolated) {
      expect(resolved).not.toBe(memberTmbId);
      expect(resolved.length).toBeLessThanOrEqual(43);
    }
    expect(new Set(allIsolated).size).toBe(allIsolated.length);
  });

  it('bounds 1024-char multibyte UTF-8 identifiers and prevents delimiter concatenation collisions', () => {
    const longMultibyteUid = '用户🔑'.repeat(300).slice(0, 1024);
    const results = [
      resolveAppSandboxUserId({ type: 'share', outLinkId, outLinkUid: longMultibyteUid }),
      resolveAppSandboxUserId({ type: 'channel', outLinkId, chatUserId: longMultibyteUid }),
      resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        apiKeyId: apiKeyIdA,
        customUid: longMultibyteUid
      }),
      resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId: apiKeyIdA,
        customUid: longMultibyteUid
      })
    ];
    for (const value of results) {
      expect(value.length).toBeLessThanOrEqual(43);
      expect(value.length).toBeLessThanOrEqual(128);
    }

    // 使用 NUL 分隔符避免 ("ab", "c") 与 ("a", "bc") 拼接碰撞。
    expect(resolveAppSandboxUserId({ type: 'share', outLinkId: 'ab', outLinkUid: 'c' })).not.toBe(
      resolveAppSandboxUserId({ type: 'share', outLinkId: 'a', outLinkUid: 'bc' })
    );
    expect(
      resolveAppSandboxUserId({
        type: 'appApiKey',
        appId: 'ab',
        customUid: 'c'
      })
    ).not.toBe(
      resolveAppSandboxUserId({
        type: 'appApiKey',
        appId: 'a',
        customUid: 'bc'
      })
    );
  });

  it('fails closed when required identity fields are missing', () => {
    expect(() => resolveAppSandboxUserId({ type: 'member', tmbId: '' })).toThrow();
    expect(() => resolveAppSandboxUserId({ type: 'share', outLinkId, outLinkUid: '' })).toThrow();
    expect(() => resolveAppSandboxUserId({ type: 'appApiKey', appId, apiKeyId: '' })).toThrow();
    expect(() =>
      resolveAppSandboxUserId({
        type: 'personalApiKey',
        tmbId: memberTmbId,
        apiKeyId: '',
        customUid: 'u1'
      })
    ).toThrow();
  });
});
