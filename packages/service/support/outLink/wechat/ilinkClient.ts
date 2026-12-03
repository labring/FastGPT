import crypto from 'crypto';
import z from 'zod';
import { delay } from '@fastgpt/global/common/system/utils';
import { fetchWechat, getWechatBaseUrl, WechatRequestPolicyError } from './request';

const CHANNEL_VERSION = '1.0.0';
const ILINK_APP_ID = 'bot';
const ILINK_APP_CLIENT_VERSION = String(1 << 16);
const BOT_TYPE = '3';
const LONG_POLL_TIMEOUT_MS = 35_000;
const SEND_TIMEOUT_MS = 15_000;
const RESPONSE_BODY_TIMEOUT_MS = 15_000;

export const WechatMessageType = {
  USER: 1,
  BOT: 2
} as const;

export const WechatMessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5
} as const;

export const WechatMessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2
} as const;

const formatFetchError = (err: unknown) => {
  if (!(err instanceof Error)) return String(err);

  const cause = err.cause as
    | {
        code?: string;
        message?: string;
        name?: string;
      }
    | undefined;

  return [
    `${err.name}: ${err.message}`,
    cause?.code ? `causeCode=${cause.code}` : '',
    cause?.name ? `causeName=${cause.name}` : '',
    cause?.message ? `causeMessage=${cause.message}` : ''
  ]
    .filter(Boolean)
    .join('; ');
};

export type WeixinMessage = {
  /** WeChat message IDs are uint64 and must remain strings after parsing. */
  message_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
  create_time_ms?: number;
};

export type CDNMedia = {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
};

export type ImageItem = {
  media?: CDNMedia;
  thumb_media?: CDNMedia;
  aeskey?: string;
  url?: string;
};

export type FileItem = {
  media?: CDNMedia;
  file_name?: string;
  md5?: string;
  len?: string;
};

export type VideoItem = {
  media?: CDNMedia;
  file_name?: string;
};

export type RefMessage = {
  title?: string;
  message_item?: MessageItem;
};

export type MessageItem = {
  type?: number;
  msg_id?: string;
  text_item?: { text?: string };
  voice_item?: { text?: string; media?: CDNMedia };
  image_item?: ImageItem;
  file_item?: FileItem;
  video_item?: VideoItem;
  ref_msg?: RefMessage;
};

export type GetUpdatesResponse = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
};

export type QRCodeResponse = {
  qrcode?: string;
  qrcode_img_content?: string;
  ret?: number;
  errcode?: number;
  errmsg?: string;
};

export type QRStatusResponse = {
  status?: string;
  ret?: number;
  errcode?: number;
  errmsg?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
};

/** 外部 iLink 响应常显式返回 null，统一归一化为 undefined 保持 TS 契约并避免误拒。 */
const opt = <T extends z.ZodTypeAny>(schema: T) =>
  schema.nullish().transform((val) => (val === null ? undefined : val));

const optStringOrNumber = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((val) => (val === null || val === undefined ? undefined : String(val)));

const CDNMediaSchema = z.object({
  encrypt_query_param: opt(z.string()),
  aes_key: opt(z.string()),
  encrypt_type: opt(z.number()),
  full_url: opt(z.string())
});

const ImageItemSchema = z.object({
  media: opt(CDNMediaSchema),
  thumb_media: opt(CDNMediaSchema),
  aeskey: opt(z.string()),
  url: opt(z.string())
});

const FileItemSchema = z.object({
  media: opt(CDNMediaSchema),
  file_name: opt(z.string()),
  md5: opt(z.string()),
  len: optStringOrNumber
});

const VideoItemSchema = z.object({
  media: opt(CDNMediaSchema),
  file_name: opt(z.string())
});

const RefMessageSchema: z.ZodType<RefMessage> = z.object({
  title: opt(z.string()),
  message_item: opt(z.lazy(() => MessageItemSchema))
});

const MessageItemSchema: z.ZodType<MessageItem> = z.object({
  type: opt(z.number()),
  msg_id: optStringOrNumber,
  text_item: opt(z.object({ text: opt(z.string()) })),
  voice_item: opt(
    z.object({
      text: opt(z.string()),
      media: opt(CDNMediaSchema)
    })
  ),
  image_item: opt(ImageItemSchema),
  file_item: opt(FileItemSchema),
  video_item: opt(VideoItemSchema),
  ref_msg: opt(z.lazy(() => RefMessageSchema))
});

const WeixinMessageSchema = z.object({
  message_id: optStringOrNumber,
  from_user_id: opt(z.string()),
  to_user_id: opt(z.string()),
  message_type: opt(z.number()),
  message_state: opt(z.number()),
  item_list: opt(z.array(MessageItemSchema)),
  context_token: opt(z.string()),
  create_time_ms: opt(z.number())
});

const GetUpdatesResponseSchema = z.object({
  ret: opt(z.number()),
  errcode: opt(z.number()),
  errmsg: opt(z.string()),
  msgs: opt(z.array(WeixinMessageSchema)),
  get_updates_buf: opt(z.string())
});

const QRCodeResponseSchema = z.object({
  qrcode: opt(z.string()),
  qrcode_img_content: opt(z.string()),
  ret: opt(z.number()),
  errcode: opt(z.number()),
  errmsg: opt(z.string())
});

const QRStatusResponseSchema = z.object({
  status: opt(z.string()),
  ret: opt(z.number()),
  errcode: opt(z.number()),
  errmsg: opt(z.string()),
  bot_token: opt(z.string()),
  ilink_bot_id: opt(z.string()),
  baseurl: opt(z.string()),
  ilink_user_id: opt(z.string())
});

const SendMessageResponseSchema = z.object({
  ret: opt(z.number()),
  errcode: opt(z.number()),
  errmsg: opt(z.string())
});

export class ILinkClient {
  private baseUrl: string;
  private token?: string;

  constructor(baseUrl?: string, token?: string) {
    this.baseUrl = getWechatBaseUrl(baseUrl);
    this.token = token;
  }

  private randomUin(): string {
    const uint32 = crypto.randomBytes(4).readUInt32BE(0);
    return Buffer.from(String(uint32), 'utf-8').toString('base64');
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': this.randomUin(),
      ...this.buildCommonHeaders()
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    return headers;
  }

  private buildCommonHeaders(): Record<string, string> {
    return {
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': ILINK_APP_CLIENT_VERSION
    };
  }

  private async post(endpoint: string, body: string, timeoutMs: number): Promise<string> {
    return this.request(endpoint, {
      timeoutMs,
      init: { method: 'POST', headers: this.buildHeaders(), body }
    });
  }

  /** 分别限制等待响应头与读取响应体的时间，保留上游请求的错误类别。 */
  private async request(
    endpoint: string,
    { init, timeoutMs }: { init: RequestInit; timeoutMs: number }
  ): Promise<string> {
    const url = `${this.baseUrl}/${endpoint}`;
    const method = init.method ?? 'GET';
    const path = endpoint.split('?', 1)[0];
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    let receivedHeaders = false;

    try {
      const res = await fetchWechat(
        { url, endpoint: 'ilink' },
        {
          ...init,
          signal: controller.signal
        }
      );
      receivedHeaders = true;
      if (res.ok === false) {
        // 非 2xx 不将原始响应体拼入异常文本，避免 HTML 或上游正文进入日志与告警。
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
      }
      // 响应头可能在长轮询时限末尾到达，响应体使用独立的读取时限。
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), RESPONSE_BODY_TIMEOUT_MS);
      return await res.text();
    } catch (err) {
      if (
        err instanceof WechatRequestPolicyError ||
        (controller.signal.aborted && !receivedHeaders)
      ) {
        throw err;
      }
      throw new Error(`iLink ${method} ${path} failed: ${formatFetchError(err)}`, {
        cause: err
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 在协议解析边界将畸形响应转为不含正文的错误，避免原始 HTML 或上游内容进入日志。 */
  private parseJson<T>(
    operation: string,
    raw: string,
    schema: z.ZodType<T>,
    reviver?: (key: string, value: unknown, context: { source: string }) => unknown
  ): T {
    let rawParsed: unknown;
    try {
      rawParsed = reviver ? Reflect.apply(JSON.parse, JSON, [raw, reviver]) : JSON.parse(raw);
    } catch {
      throw new Error(`iLink ${operation} returned invalid JSON`);
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error(`iLink ${operation} returned unexpected JSON payload`);
    }
    const parsed = schema.safeParse(rawParsed);
    if (!parsed.success) {
      throw new Error(`iLink ${operation} returned unexpected JSON payload`);
    }
    return parsed.data;
  }

  async getQRCode(): Promise<QRCodeResponse> {
    const raw = await this.post(
      `ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`,
      JSON.stringify({ local_token_list: [] }),
      SEND_TIMEOUT_MS
    );
    return this.parseJson('get_bot_qrcode', raw, QRCodeResponseSchema);
  }

  async getQRCodeStatus(qrcode: string): Promise<QRStatusResponse> {
    try {
      const raw = await this.request(
        `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        {
          init: { headers: this.buildCommonHeaders() },
          timeoutMs: LONG_POLL_TIMEOUT_MS
        }
      );
      return this.parseJson('get_qrcode_status', raw, QRStatusResponseSchema);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return { status: 'wait' };
      throw err;
    }
  }

  /** 返回上游响应，或以 undefined 表示本地在收到响应头前达到长轮询时限。 */
  async getUpdates(buf: string): Promise<GetUpdatesResponse | undefined> {
    const body = JSON.stringify({
      get_updates_buf: buf,
      base_info: { channel_version: CHANNEL_VERSION }
    });
    try {
      const raw = await this.post('ilink/bot/getupdates', body, LONG_POLL_TIMEOUT_MS);
      // ! JSON.parse reviver context.source requires Node.js >=22.
      return this.parseJson('getupdates', raw, GetUpdatesResponseSchema, (key, value, context) => {
        if ((key !== 'message_id' && key !== 'msg_id') || typeof value !== 'number') return value;
        return context.source;
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // 腾讯参考客户端此时继续轮询。按失败停用可能误停空闲渠道，因此持续无响应也不会触发停用。
        return undefined;
      }
      throw err;
    }
  }

  async sendMessage(params: {
    to_user_id: string;
    text: string;
    context_token: string;
  }): Promise<void> {
    // 重试时复用 client_id，避免请求已送达但响应丢失时产生重复消息。
    const clientId = `fastgpt:${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const body = JSON.stringify({
      msg: {
        from_user_id: '',
        to_user_id: params.to_user_id,
        client_id: clientId,
        message_type: WechatMessageType.BOT,
        message_state: WechatMessageState.FINISH,
        item_list: [{ type: WechatMessageItemType.TEXT, text_item: { text: params.text } }],
        context_token: params.context_token
      },
      base_info: { channel_version: CHANNEL_VERSION }
    });
    const send = async () => {
      const raw = await this.post('ilink/bot/sendmessage', body, SEND_TIMEOUT_MS);
      const resp = this.parseJson('sendmessage', raw, SendMessageResponseSchema);
      if (resp.ret && resp.ret !== 0) {
        throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? '(none)'}`);
      }
    };

    try {
      await send();
    } catch (error) {
      if (error instanceof WechatRequestPolicyError) throw error;
      await delay(500);
      await send();
    }
  }
}
