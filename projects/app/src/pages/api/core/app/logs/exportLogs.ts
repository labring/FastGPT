import {
  assertExportScope,
  createExportTicket,
  type ExportDownloadContext,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import { z } from 'zod';
import {
  getChatPublishSourceName,
  getChatPublishSourceType
} from '@fastgpt/global/common/chat/publishSource';
import { extendChatPublishSources } from '@fastgpt/service/core/chat/publishSource/service';
import { buildAppChatLogFilter } from '@fastgpt/service/core/app/logs/utils';
import {
  computeAverageResponseTime,
  createAppChatLogExportCursor,
  createAppVersionNameLoader,
  findChatResponsePointsMap,
  findExportChatItemStatsMap,
  type AppChatLogExportDoc,
  type ExportChatItemBatchStats
} from '@fastgpt/service/core/app/logs/entity';
import type { NextApiResponse } from 'next';
import { formatDateWithOffset } from '@fastgpt/global/common/time/fixedOffset';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { getTeamMemberMap } from '@fastgpt/service/support/user/team/utils';
import type { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { writeXlsxResponse } from '@fastgpt/service/common/file/xlsx/response';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  assertMemberRateLimit,
  MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { getTimezoneCodeFromStr } from '@fastgpt/global/common/time/timezone';
import { getLocationFromIp } from '@fastgpt/service/common/geo';
import { getDisplayChatTitle } from '@fastgpt/service/core/chat/title';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { translateApiMessageWithParams } from '@fastgpt/service/common/i18n/request';
import { LanguageSchema } from '@fastgpt/global/common/i18n/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ExportChatLogsBodySchema } from '@fastgpt/global/openapi/core/app/log/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  formatAppLogRegion,
  isUnselectedLogUserFilter,
  normalizeOriginIp
} from '@fastgpt/global/core/app/logs/utils';
import { parseCsvHeader } from '@fastgpt/service/common/file/csv';

const formatCell = (data: unknown): string => {
  if (data === null || data === undefined) return '';
  return typeof data === 'object' ? JSON.stringify(data) : String(data);
};

const schema = z.object({
  body: ExportChatLogsBodySchema,
  locale: LanguageSchema,
  filename: z.string()
});
const ticket = createExportTicket({ path: exportPaths.exportLogs, schema });
const authorize = (req: ApiRequestProps, appId?: string) =>
  authApp({
    req,
    authToken: true,
    authAppApiKey: true,
    appId,
    per: AppReadChatLogPerVal
  });
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  const { body } = parseApiInput({ req, bodySchema: ExportChatLogsBodySchema });
  const { teamId, tmbId, appId, app } = await authorize(req, body.appId);
  await assertMemberRateLimit({
    policy: MemberRateLimitPolicy.ExportChatLogs,
    memberId: String(tmbId)
  });
  const filename = translateApiMessageWithParams({
    message: i18nT('app:export_log_filename'),
    params: { name: app.name }
  });
  return {
    scope: [teamId, tmbId, appId, app.teamId],
    data: { body, locale: getLocale(req), filename }
  };
});
async function handler({
  req,
  res,
  scope,
  data
}: ExportDownloadContext<ApiRequestProps, NextApiResponse, z.output<typeof schema>>) {
  const { locale, filename } = data;
  const {
    appId: requestedAppId,
    dateStart,
    dateEnd,
    sources,
    tmbIds,
    outLinkUids,
    chatSearch,
    searchType,
    title,
    sourcesMap,
    logKeys = [],
    feedbackType,
    unreadOnly,
    errorFilter
  } = data.body;
  const timezoneCode = getTimezoneCodeFromStr(dateStart);
  const { teamId, tmbId, app, appId } = await authorize(req, requestedAppId);
  assertExportScope(scope, [teamId, tmbId, appId, app.teamId]);
  const { chatConfig } = await getAppLatestVersion(appId, app);
  const variables = (chatConfig.variables || []).filter(
    (item) => item.type !== VariableInputEnum.password
  );
  const header = [...parseCsvHeader(title), ...variables.map(({ label }) => label)];

  const sheetName = 'Chat Logs';
  const logExportAudit = () => {
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.EXPORT_APP_CHAT_LOG,
      resources: [buildAppAuditResource(app)],
      params: {
        appName: app.name,
        appType: getI18nAppType(app.type)
      }
    });
  };

  // 用户未选择时鉴权后只返回表头，避免再跑成员聚合和聊天日志查询。
  if (isUnselectedLogUserFilter(tmbIds, outLinkUids)) {
    await writeXlsxResponse({ res, filename, sheet: { name: sheetName, rows: () => [header] } });
    logExportAudit();
    return;
  }

  const needVersionName = logKeys.includes(AppLogKeysEnum.VERSION_NAME);
  const needPoints = logKeys.includes(AppLogKeysEnum.POINTS);
  const needResponseTime = logKeys.includes(AppLogKeysEnum.RESPONSE_TIME);
  const needFeedback = logKeys.includes(AppLogKeysEnum.FEEDBACK);
  const needCustomFeedback = logKeys.includes(AppLogKeysEnum.CUSTOM_FEEDBACK);
  const needAnnotated = logKeys.includes(AppLogKeysEnum.ANNOTATED_COUNT);

  const where = buildAppChatLogFilter({
    appId,
    dateStart,
    dateEnd,
    sources,
    tmbIds,
    outLinkUids,
    chatSearch,
    searchType,
    feedbackType,
    unreadOnly,
    errorFilter
  });

  const versionNameLoader = createAppVersionNameLoader();

  type ExportRenderRow = Awaited<
    ReturnType<typeof extendChatPublishSources<AppChatLogExportDoc>>
  >[number];

  const renderRow = ({
    doc,
    itemStats,
    responsePoints,
    memberDisplayMap
  }: {
    doc: ExportRenderRow;
    itemStats: ExportChatItemBatchStats | undefined;
    responsePoints: number;
    memberDisplayMap: Awaited<ReturnType<typeof getTeamMemberMap>>;
  }) => {
    const createdTime = doc.createTime
      ? formatDateWithOffset({
          time: doc.createTime,
          offset: timezoneCode,
          format: 'YYYY-MM-DD HH:mm:ss'
        })
      : '';
    const lastConversationTime = doc.updateTime
      ? formatDateWithOffset({
          time: doc.updateTime,
          offset: timezoneCode,
          format: 'YYYY-MM-DD HH:mm:ss'
        })
      : '';
    const channelType = doc.publishSource?.type as ChatSourceEnum | undefined;
    const source = channelType ? sourcesMap[channelType]?.label || '-' : '-';
    const titleStr = getDisplayChatTitle({ customTitle: doc.customTitle, title: doc.title });
    const authorizerId = String(doc.tmbId ?? '');
    const member = memberDisplayMap.get(authorizerId);
    // 保留成员 ID；仅拼接原始姓名，避免缺名成员被展示为 id:unknown。
    const authorizer = member?.name?.trim()
      ? `${authorizerId}:${member.name}`
      : authorizerId || '-';
    const averageResponseTime = computeAverageResponseTime(
      itemStats?.totalResponseTime,
      itemStats?.aiMessageCount
    );
    const totalPoints = (itemStats?.totalPointsFromChatItem ?? 0) + responsePoints;

    const valueMap: Record<string, () => unknown> = {
      [AppLogKeysEnum.PUBLISH_SOURCE_TYPE]: () => source,
      [AppLogKeysEnum.SOURCE]: () =>
        getChatPublishSourceName({
          type: getChatPublishSourceType(doc),
          name: doc.publishSource?.name,
          sourceName: doc.sourceName
        }) ?? '-',
      [AppLogKeysEnum.CREATED_TIME]: () => createdTime,
      [AppLogKeysEnum.LAST_CONVERSATION_TIME]: () => lastConversationTime,
      [AppLogKeysEnum.USER]: () => doc.outLinkUid || authorizer,
      [AppLogKeysEnum.AUTH_USER]: () => authorizer,
      [AppLogKeysEnum.TITLE]: () => titleStr,
      [AppLogKeysEnum.SESSION_ID]: () => doc.chatId || '-',
      [AppLogKeysEnum.MESSAGE_COUNT]: () => itemStats?.messageCount ?? 0,
      [AppLogKeysEnum.FEEDBACK]: () => {
        const goodItems = (itemStats?.userGoodFeedbackItems || []).map((item: any) => ({
          chatItemId: item._id,
          feedback: item.userGoodFeedback
        }));
        const badItems = (itemStats?.userBadFeedbackItems || []).map((item: any) => ({
          chatItemId: item._id,
          feedback: item.userBadFeedback
        }));
        return { good: goodItems, bad: badItems };
      },
      [AppLogKeysEnum.CUSTOM_FEEDBACK]: () => {
        const customItems = (itemStats?.customFeedbackItems || []).map((item: any) => ({
          chatItemId: item._id,
          feedbacks: item.customFeedbacks || []
        }));
        return customItems;
      },
      [AppLogKeysEnum.ANNOTATED_COUNT]: () => {
        const markItems = (itemStats?.markItems || []).map((item: any) => {
          const feedback = item.adminFeedback;
          // 保持日志导出的 feedback.dataId 契约：新记录存 feedbackDataId，导出边界统一补回 dataId。
          const normalizedFeedback =
            feedback && typeof feedback === 'object'
              ? {
                  ...feedback,
                  ...(feedback.dataId === undefined && typeof feedback.feedbackDataId === 'string'
                    ? { dataId: feedback.feedbackDataId }
                    : {})
                }
              : feedback;
          return {
            chatItemId: item._id,
            feedback: normalizedFeedback
          };
        });
        return markItems;
      },
      [AppLogKeysEnum.RESPONSE_TIME]: () =>
        averageResponseTime ? Number(averageResponseTime).toFixed(2) : 0,
      [AppLogKeysEnum.ERROR_COUNT]: () => doc.errorCount || 0,
      [AppLogKeysEnum.POINTS]: () => (totalPoints ? Number(totalPoints).toFixed(2) : 0),
      [AppLogKeysEnum.REGION]: () => {
        const originIp = normalizeOriginIp(doc.metadata?.originIp);
        if (!originIp) return '-';
        return formatAppLogRegion({
          originIp,
          region: getLocationFromIp(originIp, locale)
        });
      },
      [AppLogKeysEnum.VERSION_NAME]: () => versionNameLoader.get(doc.appVersionId),
      chatDetails: () => itemStats?.chatDetails || []
    };

    return [
      ...[...logKeys, 'chatDetails'].map((key) => formatCell(valueMap[key]?.())),
      ...variables.map(({ key }) => formatCell(doc.variables?.[key]))
    ];
  };

  /** 同批补齐发布渠道、版本和消息统计，按工作簿背压逐行输出。 */
  async function* formatBatch(batch: AppChatLogExportDoc[]) {
    const batchChatIds = Array.from(new Set(batch.map((doc) => doc.chatId).filter(Boolean)));
    const [rows, , itemStatsMap, responsePointsMap, memberDisplayMap] = await Promise.all([
      // root 可跨团队读日志，渠道和成员均属于应用团队，审计仍记录发起身份。
      extendChatPublishSources({ list: batch, teamId: app.teamId, appId }),
      needVersionName
        ? versionNameLoader.preload(batch.map((doc) => doc.appVersionId))
        : Promise.resolve(),
      findExportChatItemStatsMap({
        appId,
        chatIds: batchChatIds,
        needResponseTime,
        needPoints,
        needFeedback,
        needCustomFeedback,
        needAnnotated
      }),
      needPoints
        ? findChatResponsePointsMap({ appId, chatIds: batchChatIds })
        : Promise.resolve(new Map<string, number>()),
      getTeamMemberMap({
        teamId: app.teamId,
        fields: '_id name',
        memberIds: [...new Set(batch.flatMap((doc) => (doc.tmbId ? [String(doc.tmbId)] : [])))]
      })
    ]);
    for (const row of rows) {
      yield renderRow({
        doc: row,
        itemStats: itemStatsMap.get(row.chatId),
        responsePoints: responsePointsMap.get(row.chatId) ?? 0,
        memberDisplayMap
      });
    }
  }

  async function* iterateCursor<T>(
    cursor: AsyncIterable<T> & { close: () => Promise<void> },
    signal: AbortSignal
  ): AsyncGenerator<T> {
    const close = () => cursor.close().catch(() => undefined);
    const onAbort = () => void close();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      signal.throwIfAborted();
      for await (const doc of cursor) {
        signal.throwIfAborted();
        yield doc;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await close();
    }
  }

  async function* rows(signal: AbortSignal) {
    yield header;
    const cursor = createAppChatLogExportCursor({
      filter: where,
      needVersionName,
      needVariables: variables.length > 0
    });
    let batch: AppChatLogExportDoc[] = [];
    for await (const doc of iterateCursor(cursor, signal)) {
      batch.push(doc);
      if (batch.length === 200) {
        yield* formatBatch(batch);
        batch = [];
      }
    }
    // 断开连接时 close() 也可能让游标正常结束，不能继续补查最后一批。
    signal.throwIfAborted();
    if (batch.length) yield* formatBatch(batch);
  }

  try {
    await writeXlsxResponse({ res, filename, sheet: { name: sheetName, rows } });
  } finally {
    logExportAudit();
  }
}

export const config = { api: { responseLimit: false } };
export default NextAPI(ticket.download(handler), nativeDownloadOptions);
