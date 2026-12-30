import { createAuxiliaryGenerationStream } from './stream';
import { createAuxiliaryGenerationUsage } from '../../../support/wallet/usage/auxiliary';
import { createChatStopController } from '../../chat/stop';
import type { AuxiliaryGenerationRunParams, AuxiliaryGenerationRunResult } from './type';

/**
 * 执行一次辅助生成。
 *
 * 该函数负责鉴权之后的通用生命周期：余额校验、用量记录、SSE 初始化、
 * stop 标记、processor 调用和结束事件。业务差异由调用方传入的 processor 承担。
 */
export const runAuxiliaryGeneration = async <T>({
  req,
  res,
  teamId,
  tmbId,
  userId,
  isRoot,
  lang,
  appName,
  relatedObjectName,
  sourceType,
  sourceId,
  chatId,
  generationToken,
  runId,
  epoch,
  query,
  userAnswer,
  files,
  data,
  histories,
  usageSource,
  processor,
  maxFiles,
  customPdfParse,
  onStreamContextReady
}: AuxiliaryGenerationRunParams<T>): Promise<
  AuxiliaryGenerationRunResult & {
    streamContext: Awaited<ReturnType<typeof createAuxiliaryGenerationStream>>;
  }
> => {
  const startedAt = Date.now();
  const stopController = await createChatStopController({
    sourceType,
    sourceId,
    chatId
  });
  let streamContext: Awaited<ReturnType<typeof createAuxiliaryGenerationStream>> | undefined;

  try {
    streamContext = await createAuxiliaryGenerationStream({
      req,
      res,
      teamId,
      sourceType,
      sourceId,
      chatId,
      generationToken,
      runId,
      epoch
    });
    onStreamContextReady?.(streamContext);
    const usageContext = await createAuxiliaryGenerationUsage({
      teamId,
      tmbId,
      appName,
      relatedObjectName,
      sourceType,
      sourceId,
      usageSource
    });
    const result = await processor({
      query,
      userAnswer,
      files,
      data,
      histories,
      requestOrigin: req.headers.origin,
      streamWriter: streamContext.write,
      checkIsStopping: stopController.checkIsStopping,
      stopSignal: stopController.stopSignal,
      usageSink: usageContext.pushUsage,
      maxFiles,
      customPdfParse,
      user: {
        teamId,
        tmbId,
        userId,
        isRoot,
        lang
      }
    }).finally(usageContext.flush);

    return {
      ...result,
      durationSeconds: +((Date.now() - startedAt) / 1000).toFixed(2),
      streamContext
    };
  } catch (error) {
    // 调用方通过 onStreamContextReady 接管流上下文时，由外层在落库、释放租约和写入错误帧后统一收尾。
    if (!onStreamContextReady) {
      await streamContext?.flushResume().catch(() => undefined);
      streamContext?.cleanup();
    }
    throw error;
  } finally {
    await stopController.cleanup();
  }
};
