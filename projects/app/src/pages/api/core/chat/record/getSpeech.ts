import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { NextAPI } from '@/service/middleware/entry';
import { jsonRes } from '@fastgpt/service/common/response';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import type { NextApiResponse } from 'next';

import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { pushAudioSpeechUsage } from '@/service/support/wallet/usage/push';
import { getUsageTarget, authType2UsageSource } from '@/service/support/wallet/usage/utils';
import { text2Speech } from '@fastgpt/service/core/ai/audio/speech';
import { getTTSBillableUsage } from '@fastgpt/service/core/ai/audio/utils';

import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { GetChatSpeechBodySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  buildTTSBufferCacheKey,
  ttsBufferService
} from '@fastgpt/service/common/buffer/tts/service';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getSafeHttpErrorFields } from '@fastgpt/service/common/api/httpError';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { authTargetModelResource } from '@fastgpt/service/core/app/resource/service';

/*
1. get tts from chatItem store
2. get tts from ai
4. push bill
*/
async function handler(req: ApiRequestProps, res: NextApiResponse) {
  /** 音频开始输出后只能关闭失效连接，不能向音频字节中追加 JSON 错误。 */
  const writeSpeechError = (error: unknown) => {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
    jsonRes(res, { code: 500, error });
  };

  try {
    const {
      chatId,
      customUid,
      authProxy,
      ttsConfig,
      input,
      sourceType,
      sourceId,
      outLinkAuthData
    } = parseApiInput({
      req,
      bodySchema: GetChatSpeechBodySchema
    }).body;

    if ((ttsConfig.modelId === undefined && ttsConfig.model === undefined) || !ttsConfig.voice) {
      throw new Error('model reference or voice not found');
    }

    const {
      teamId,
      tmbId,
      isRoot,
      authType,
      app: usageApp,
      skill: usageSkill,
      sourceType: resolvedSourceType,
      sourceId: resolvedSourceId,
      chat
    } = await authChatTargetCrud({
      chatId,
      customUid,
      authProxy,
      req,
      authToken: true,
      authApiKey: true,
      sourceType,
      sourceId,
      outLinkAuthData
    });
    const modelHandle = await getTeamModelHandle({ teamId });
    const ttsModel = modelHandle.getModelData(
      {
        modelId: ttsConfig.modelId,
        model: ttsConfig.model
      },
      { type: ModelTypeEnum.tts }
    );
    await authTargetModelResource({
      targetType: resolvedSourceType,
      targetId: resolvedSourceId,
      modelId: ttsModel.modelId,
      teamId,
      tmbId,
      isRoot,
      authType,
      handle: modelHandle
    });
    const voiceData = ttsModel.config.voices.find((item) => item.value === ttsConfig.voice);

    if (!voiceData) {
      throw new Error('voice not found');
    }

    const cacheKey = buildTTSBufferCacheKey({
      model: ttsModel.model,
      voice: ttsConfig.voice,
      text: input,
      speed: ttsConfig.speed
    });

    /* get audio from buffer */
    const ttsBuffer = await ttsBufferService.getAudioBuffer(cacheKey);

    // 声明音频类型即可让 NextAPI 跳过默认 JSON；不提前 flush，首包前失败仍可返回 JSON。
    res.setHeader('Content-Type', 'audio/mpeg');

    if (ttsBuffer) {
      return res.end(ttsBuffer);
    }

    /* request audio */
    await text2Speech({
      res,
      input,
      model: ttsModel,
      voice: ttsConfig.voice,
      speed: ttsConfig.speed,
      onSuccess: async ({ model, buffer, usage }) => {
        const logger = getLogger(LogCategories.MODULE.WALLET.USAGE);
        // 首包已经发送，登记和缓存各自记录故障，不能再向音频流写入错误响应。
        try {
          await pushAudioSpeechUsage({
            upstream: usage,
            debug: chat?.source === ChatSourceEnum.test,
            relatedObjectName: usageSkill?.name || usageApp?.name,
            ...getUsageTarget(resolvedSourceType, resolvedSourceId),
            model,
            usage: getTTSBillableUsage({
              pricing: model.pricing,
              charsLength: input.length,
              usage
            }),
            tmbId,
            teamId,
            source: authType2UsageSource({ authType })
          });
        } catch (error) {
          logger.error('TTS usage registration failed', {
            teamId,
            modelId: model.modelId,
            error: new Error('TTS usage registration failed'),
            ...getSafeHttpErrorFields({ error, statusSource: 'responseOrDirect' })
          });
        }
        try {
          await ttsBufferService.saveAudioBuffer({
            ...cacheKey,
            buffer
          });
        } catch (error) {
          logger.warn('TTS buffer save failed', {
            teamId,
            modelId: model.modelId,
            error: new Error('TTS buffer save failed'),
            ...getSafeHttpErrorFields({ error, statusSource: 'responseOrDirect' })
          });
        }
      },
      onError: writeSpeechError
    });
  } catch (err) {
    writeSpeechError(err);
  }
}

export default NextAPI(handler);
