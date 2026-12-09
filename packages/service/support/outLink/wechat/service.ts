import { randomUUID } from 'node:crypto';
import { WECHAT_QR_LOGIN_TTL_SECONDS, wechatQrLoginCache } from '@fastgpt/dal/redis/caches';
import { UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { WechatAppSchema, type OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { getLogger, LogCategories } from '../../../common/logger';
import type { ClientSession } from '../../../common/mongo';
import { MongoOutLink } from '../schema';
import { ILinkClient, type QRStatusResponse } from './ilinkClient';
import { startWechatPolling } from './mq';
import { getWechatBaseUrl, WechatRequestPolicyError } from './request';

const logger = getLogger(LogCategories.MODULE.OUTLINK.WECHAT);
const QrAttemptSchema = WechatAppSchema.pick({ qrAttemptId: true, bindingId: true });

/** 先登记会话，再向微信取码。迟到的旧请求只能写入自己的缓存。 */
export async function generateWechatQrCode({
  outLinkId,
  tmbId
}: {
  outLinkId: string;
  tmbId: string;
}) {
  const attemptId = randomUUID();
  const result = await MongoOutLink.updateOne(
    { _id: outLinkId, type: PublishChannelEnum.wechat },
    { $set: { 'app.qrAttemptId': attemptId } }
  );
  if (!result.matchedCount) throw OutLinkErrEnum.unExist;

  const qr = await (async () => {
    try {
      return await new ILinkClient().getQRCode();
    } catch (error) {
      if (error instanceof WechatRequestPolicyError) throw error;
      logger.error('Wechat QR code request failed', { outLinkId, error });
      throw new UserError(
        'WeChat QR code request failed',
        i18nT('publish:wechat.qr_generate_failed'),
        { cause: error }
      );
    }
  })();
  if (
    typeof qr.qrcode !== 'string' ||
    qr.qrcode.length === 0 ||
    typeof qr.qrcode_img_content !== 'string' ||
    qr.qrcode_img_content.length === 0
  ) {
    throw new Error('iLink returned invalid QR image content');
  }
  await wechatQrLoginCache.set({ outLinkId, tmbId, attemptId, data: { qrcode: qr.qrcode } });
  return {
    ...qr,
    qrcode: qr.qrcode,
    qrcode_img_content: qr.qrcode_img_content,
    attemptId,
    expireTime: WECHAT_QR_LOGIN_TTL_SECONDS
  };
}

/** 只允许当前扫码会话生效，同一次确认重试只补调度，不重置已绑定的连接。 */
export async function getWechatQrStatus({
  outLink,
  tmbId,
  requestedAttemptId
}: {
  outLink: Pick<OutLinkSchemaType, '_id' | 'shareId'> & { app?: unknown };
  tmbId: string;
  requestedAttemptId?: string;
}): Promise<QRStatusResponse['status']> {
  const outLinkId = String(outLink._id);
  const { data: app } = QrAttemptSchema.safeParse(outLink.app);
  const attemptId = app?.qrAttemptId;
  // 旧版本在途二维码没有对应的绑定会话，升级后从生成二维码入口重新开始。
  if (!attemptId || (requestedAttemptId !== undefined && requestedAttemptId !== attemptId)) {
    return 'expired';
  }
  const qr = await wechatQrLoginCache.get({ outLinkId, tmbId, attemptId });
  if (!qr) return 'expired';

  if (app.bindingId !== attemptId) {
    const confirmation = await (async () => {
      try {
        return await new ILinkClient().getQRCodeStatus(qr.qrcode);
      } catch (error) {
        if (error instanceof WechatRequestPolicyError) throw error;
        logger.error('Wechat QR status request failed', { outLinkId, error });
        throw new UserError(
          'WeChat QR status request failed',
          i18nT('publish:wechat.status_check_failed'),
          { cause: error }
        );
      }
    })();
    if (confirmation.status !== 'confirmed') return confirmation.status;
    if (!confirmation.bot_token || !confirmation.ilink_bot_id) {
      throw new Error('iLink confirmed the QR code without binding credentials');
    }

    const currentAttempt = {
      _id: outLinkId,
      type: PublishChannelEnum.wechat,
      'app.qrAttemptId': attemptId
    };
    const result = await MongoOutLink.updateOne(
      { ...currentAttempt, 'app.bindingId': { $ne: attemptId } },
      {
        $set: {
          'app.token': confirmation.bot_token,
          'app.baseUrl': getWechatBaseUrl(confirmation.baseurl),
          'app.accountId': confirmation.ilink_bot_id,
          'app.userId': confirmation.ilink_user_id ?? '',
          'app.status': 'online',
          'app.bindingId': attemptId,
          'app.loginTime': new Date().toISOString(),
          'app.syncBuf': '',
          'app.lastError': ''
        }
      }
    );
    if (
      !result.modifiedCount &&
      !(await MongoOutLink.exists({ ...currentAttempt, 'app.bindingId': attemptId }))
    ) {
      return 'expired';
    }
  }

  // 缓存随 TTL 到期。保留它可让落库成功但首次入队失败的客户端确认重试。
  await startWechatPolling(outLink.shareId);
  return 'confirmed';
}

/** 下线同时撤销待确认的扫码会话，队列中的轮询会在读取状态后结束。 */
export async function logoutWechatChannel(outLinkId: string, session?: ClientSession) {
  await MongoOutLink.updateOne(
    { _id: outLinkId, type: PublishChannelEnum.wechat },
    {
      $set: { 'app.status': 'offline', 'app.token': '', 'app.lastError': '' },
      $unset: { 'app.qrAttemptId': 1 }
    },
    { session }
  );
}
