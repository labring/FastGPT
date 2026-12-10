import { randomUUID } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { WECHAT_QR_LOGIN_TTL_SECONDS, wechatQrLoginCache } from '@fastgpt/dal/redis/caches';
import { UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { WechatAppSchema, type OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import { getLogger, LogCategories } from '../../../common/logger';
import { ILinkClient } from './ilinkClient';
import { startWechatPolling } from './mq';
import { getWechatBaseUrl, WechatRequestPolicyError } from './request';

const logger = getLogger(LogCategories.MODULE.OUTLINK.WECHAT);
const QrAttemptSchema = WechatAppSchema.pick({ qrAttemptId: true, bindingId: true });

/** 先登记会话，再向微信取码。迟到的旧请求只能写入自己的缓存。 */
export async function generateWechatQrCode({
  outLinkId,
  teamId,
  tmbId
}: {
  outLinkId: string;
  teamId: string;
  tmbId: string;
}) {
  const attemptId = randomUUID();
  const matched = await injectRepo(OutLinkRepoToken).setWechatQrAttempt({
    id: outLinkId,
    teamId,
    attemptId
  });
  if (!matched) throw OutLinkErrEnum.unExist;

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
  teamId,
  tmbId,
  requestedAttemptId
}: {
  outLink: Pick<OutLinkSchemaType, '_id' | 'shareId'> & { teamId?: string; app?: unknown };
  teamId?: string;
  tmbId: string;
  requestedAttemptId?: string;
}): Promise<string> {
  const outLinkId = String(outLink._id);
  const resolvedTeamId = teamId ?? outLink.teamId;
  if (!resolvedTeamId) {
    throw OutLinkErrEnum.unExist;
  }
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
    const isUpstreamError =
      (confirmation.ret !== undefined && confirmation.ret !== 0) ||
      (confirmation.errcode !== undefined && confirmation.errcode !== 0);
    if (isUpstreamError) {
      logger.error('Wechat QR status API error', {
        outLinkId,
        ret: confirmation.ret,
        errcode: confirmation.errcode,
        errmsg: confirmation.errmsg
      });
      throw new UserError(
        `WeChat QR status API error: ret=${confirmation.ret} errcode=${confirmation.errcode}`,
        i18nT('publish:wechat.status_check_failed')
      );
    }
    if (typeof confirmation.status !== 'string' || confirmation.status.trim().length === 0) {
      logger.error('Wechat QR status response missing status', {
        outLinkId,
        ret: confirmation.ret,
        errcode: confirmation.errcode,
        errmsg: confirmation.errmsg
      });
      throw new UserError(
        'WeChat QR status response missing status',
        i18nT('publish:wechat.status_check_failed')
      );
    }
    if (confirmation.status !== 'confirmed') return confirmation.status;
    if (!confirmation.bot_token || !confirmation.ilink_bot_id) {
      throw new Error('iLink confirmed the QR code without binding credentials');
    }

    const bindResult = await injectRepo(OutLinkRepoToken).confirmWechatBinding({
      id: outLinkId,
      teamId: resolvedTeamId,
      data: {
        attemptId,
        token: confirmation.bot_token,
        baseUrl: getWechatBaseUrl(confirmation.baseurl),
        accountId: confirmation.ilink_bot_id,
        userId: confirmation.ilink_user_id ?? '',
        loginTime: new Date().toISOString()
      }
    });
    if (bindResult === 'expired') {
      return 'expired';
    }
  }

  // 缓存随 TTL 到期。保留它可让落库成功但首次入队失败的客户端确认重试。
  await startWechatPolling(outLink.shareId);
  return 'confirmed';
}

/** 下线同时撤销待确认的扫码会话，队列中的轮询会在读取状态后结束。 */
export async function logoutWechatChannel({
  outLinkId,
  teamId,
  tx
}: {
  outLinkId: string;
  teamId: string;
  tx?: DbSession;
}) {
  await injectRepo(OutLinkRepoToken).logoutWechatChannel({
    id: outLinkId,
    teamId,
    tx
  });
}
