import { describe, expect, it } from 'vitest';
import { createSchema } from 'zod-openapi';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { PushOutLinkBrandTrackBodySchema } from '@fastgpt/global/openapi/common/other/api';
import {
  OutLinkCreateBodySchema,
  OutLinkSchema,
  OutLinkUpdateBodySchema,
  OutLinkListQuerySchema,
  OutLinkListResponseSchema
} from '@fastgpt/global/openapi/support/outLink/api';
import { WechatQrcodeStatusResponseSchema } from '@fastgpt/global/openapi/support/outLink/provider/wechat';
import { OutLinkBrandTrackEventSchema } from '@fastgpt/global/support/outLink/branding';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  PublishChannelQuerySchema,
  PublishChannelReadSchema,
  PublishChannelWriteSchema,
  WechatAppSchema,
  WechatConnectionErrorReadSchema,
  WechatConnectionErrorSchema,
  WecomAppSchema,
  WecomWebSocketAppSchema
} from '@fastgpt/global/support/outLink/type';

it('documents a missing QPM without treating the legacy fallback as a list default', () => {
  const qpm = OutLinkSchema.shape.limit.unwrap().shape.QPM;
  expect(qpm.parse(undefined)).toBeUndefined();
  expect(qpm.parse(0)).toBe(100);
  expect(createSchema(qpm, { io: 'output' }).schema).not.toHaveProperty('default');
});

it.each([
  { type: PublishChannelEnum.share },
  { type: PublishChannelEnum.mcp, app: { toolName: 'support', description: 'Support' } },
  { type: PublishChannelEnum.wechat },
  { type: PublishChannelEnum.feishu }
])('defaults QPM only on creation of $type channels', (channel) => {
  const input = { appId: '68ad85a7463006c963799a01', name: 'link', ...channel };
  expect(OutLinkCreateBodySchema.parse(input).limit).toEqual({ QPM: 100, maxUsagePoints: -1 });
  expect(OutLinkCreateBodySchema.parse({ ...input, limit: { maxUsagePoints: 0 } }).limit).toEqual({
    QPM: 100,
    maxUsagePoints: 0
  });
  expect(OutLinkCreateBodySchema.parse({ ...input, limit: { QPM: 1000 } }).limit?.QPM).toBe(1000);
});

it.each([0, -1, 0.5, 1])('validates QPM=%i on create and update', (QPM) => {
  const id = '68ad85a7463006c963799a01';
  const limit = { QPM };
  expect(
    OutLinkCreateBodySchema.safeParse({
      appId: id,
      name: 'link',
      type: PublishChannelEnum.share,
      limit
    }).success
  ).toBe(Number.isInteger(QPM) && QPM > 0);
  expect(OutLinkUpdateBodySchema.safeParse({ _id: id, limit }).success).toBe(
    Number.isInteger(QPM) && QPM > 0
  );
});

const config = { botId: 'bot-1', secret: 'bot-secret', revision: 1 };

describe('WecomWebSocketAppSchema', () => {
  it('normalizes credentials and defaults to offline without status metadata', () => {
    expect(
      WecomWebSocketAppSchema.parse({ ...config, botId: ' bot-1 ', secret: ' bot-secret ' })
    ).toEqual({ ...config, connectionStatus: 'offline' });
  });

  it.each(['offline', 'online', 'error'])('accepts the %s connection state', (connectionStatus) => {
    expect(WecomWebSocketAppSchema.parse({ ...config, connectionStatus }).connectionStatus).toBe(
      connectionStatus
    );
  });

  it.each(['AUTH_FAILED', 'NETWORK_ERROR', 'CONNECTION_CONFLICT'])(
    'preserves error metadata for %s',
    (errorCode) => {
      const lastReportedAt = new Date('2026-10-13T00:00:00Z');
      expect(
        WecomWebSocketAppSchema.parse({
          ...config,
          connectionStatus: 'error',
          connectionStatusMeta: { lastReportedAt, errorCode }
        }).connectionStatusMeta
      ).toEqual({ lastReportedAt, errorCode });
    }
  );

  it.each([
    { botId: '' },
    { botId: '  ' },
    { botId: 'b'.repeat(257) },
    { secret: '' },
    { secret: '  ' },
    { secret: 's'.repeat(1025) },
    { revision: 0 },
    { revision: -1 },
    { revision: 1.5 },
    { revision: '1' },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { connectionStatus: 'unknown' },
    { connectionStatusMeta: { lastReportedAt: '2026-10-13T00:00:00Z' } },
    { connectionStatusMeta: { lastReportedAt: new Date(), errorCode: 'CONNECTING' } }
  ])('rejects invalid stored configuration %j', (patch) => {
    expect(WecomWebSocketAppSchema.safeParse({ ...config, ...patch }).success).toBe(false);
  });

  it('accepts maximum credential lengths and a safe positive revision', () => {
    expect(
      WecomWebSocketAppSchema.safeParse({
        botId: 'b'.repeat(256),
        secret: 's'.repeat(1024),
        revision: Number.MAX_SAFE_INTEGER
      }).success
    ).toBe(true);
  });
});

describe('WecomAppSchema compatibility', () => {
  it('keeps webhook credentials separate from websocket credentials', () => {
    const webhook = { CallbackToken: 'callback-token', CallbackEncodingAesKey: 'callback-key' };
    expect(WecomAppSchema.parse(webhook)).toEqual(webhook);
    expect(WecomAppSchema.safeParse(config).success).toBe(false);
    expect(WecomWebSocketAppSchema.safeParse(webhook).success).toBe(false);
  });
});

describe('WechatAppSchema and connection error read/write separation', () => {
  it('defaults missing status to offline while degrading explicit unknown status to unknown', () => {
    expect(WechatAppSchema.parse({}).status).toBe('offline');
    expect(WechatAppSchema.parse({ status: undefined }).status).toBe('offline');
    expect(WechatAppSchema.parse({ status: 'online', token: 'tok' }).status).toBe('online');
    expect(WechatAppSchema.parse({ status: 'error', token: 'tok' }).status).toBe('error');
    expect(WechatAppSchema.parse({ status: 'reconnecting', token: 'tok' })).toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      token: 'tok'
    });
    expect(WechatAppSchema.parse({ status: null, token: 'tok' }).status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('keeps strict write validation for WechatConnectionErrorSchema and optional fallback on read', () => {
    expect(WechatConnectionErrorSchema.parse('private_address')).toBe('private_address');
    expect(WechatConnectionErrorSchema.parse('session_expired')).toBe('session_expired');
    expect(WechatConnectionErrorSchema.safeParse('future_error').success).toBe(false);

    expect(WechatConnectionErrorReadSchema.parse('request_failed')).toBe('request_failed');
    expect(WechatConnectionErrorReadSchema.parse('session_expired')).toBe('session_expired');
    expect(WechatConnectionErrorReadSchema.parse(undefined)).toBeUndefined();
    expect(WechatConnectionErrorReadSchema.parse('future_error')).toBeUndefined();
  });

  it('degrades explicit unknown upstream WeChat QR login statuses to unknown while rejecting missing or empty status', () => {
    expect(WechatQrcodeStatusResponseSchema.parse({ status: 'scaned' })).toEqual({
      status: 'scaned'
    });
    expect(WechatQrcodeStatusResponseSchema.parse({ status: 'future_wechat_status' })).toEqual({
      status: UNKNOWN_ENUM_VALUE
    });
    for (const invalid of [{}, { status: undefined }, { status: '' }, { status: null }]) {
      expect(WechatQrcodeStatusResponseSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('OutLink PublishChannel and branding enum boundaries', () => {
  const objectId = '68ad85a7463006c963799a05';
  const baseListItem = {
    _id: objectId,
    shareId: 'share-id',
    teamId: objectId,
    tmbId: objectId,
    appId: objectId,
    name: 'channel'
  };

  it('enforces strict write channels and fallback query/read channels', () => {
    expect(PublishChannelWriteSchema.safeParse(PublishChannelEnum.share).success).toBe(true);
    expect(PublishChannelWriteSchema.safeParse('future_channel').success).toBe(false);

    expect(PublishChannelReadSchema.parse(PublishChannelEnum.feishu)).toBe(
      PublishChannelEnum.feishu
    );
    expect(PublishChannelReadSchema.parse('future_channel')).toBe(UNKNOWN_ENUM_VALUE);

    expect(PublishChannelQuerySchema.safeParse(undefined).success).toBe(false);
    expect(PublishChannelQuerySchema.safeParse('').success).toBe(false);
    expect(PublishChannelQuerySchema.parse(PublishChannelEnum.wechat)).toBe(
      PublishChannelEnum.wechat
    );
    expect(PublishChannelQuerySchema.parse('future_channel')).toBe(UNKNOWN_ENUM_VALUE);

    expect(
      OutLinkListQuerySchema.safeParse({ appId: objectId, type: 'future_channel' })
    ).toMatchObject({
      success: true,
      data: { appId: objectId, type: UNKNOWN_ENUM_VALUE }
    });
    expect(OutLinkListQuerySchema.safeParse({ appId: objectId }).success).toBe(false);
  });

  it('handles unknown channel types and unknown WeChat fields in OutLinkListResponseSchema', () => {
    const parsed = OutLinkListResponseSchema.parse([
      {
        ...baseListItem,
        type: PublishChannelEnum.wechat,
        app: {
          status: 'reconnecting',
          isBound: true,
          errorReason: 'future_error'
        }
      },
      {
        ...baseListItem,
        type: 'future_channel',
        app: { customFlag: true }
      }
    ]);

    expect(parsed[0]).toMatchObject({
      type: PublishChannelEnum.wechat,
      app: { status: UNKNOWN_ENUM_VALUE, isBound: true, errorReason: undefined }
    });
    expect(parsed[1]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      name: 'channel',
      app: { customFlag: true }
    });
  });

  it('keeps strict channel and branding track write discriminators', () => {
    expect(
      OutLinkCreateBodySchema.safeParse({
        appId: objectId,
        name: 'bad channel',
        type: 'future_channel'
      }).success
    ).toBe(false);
    expect(
      OutLinkCreateBodySchema.safeParse({
        appId: objectId,
        name: 'wecom ws',
        type: PublishChannelEnum.wecomWebsocket
      }).success
    ).toBe(false);

    expect(OutLinkBrandTrackEventSchema.parse(TrackEnum.shareBrandExposure)).toBe(
      TrackEnum.shareBrandExposure
    );
    expect(OutLinkBrandTrackEventSchema.safeParse('unknown_track').success).toBe(false);
    expect(
      PushOutLinkBrandTrackBodySchema.safeParse({
        authType: 'outLink',
        event: TrackEnum.shareBrandClick,
        outLinkAuthData: { shareId: 'share-id', outLinkUid: 'uid-1' }
      }).success
    ).toBe(true);
    expect(
      PushOutLinkBrandTrackBodySchema.safeParse({
        authType: 'outLink',
        event: 'unknown_track',
        outLinkAuthData: { shareId: 'share-id', outLinkUid: 'uid-1' }
      }).success
    ).toBe(false);
  });
});
