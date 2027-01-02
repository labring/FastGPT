import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import * as chatType from '@fastgpt/global/core/chat/type';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import type {
  GetResDataNodeResponseType,
  GetResDataQueryRuntimeType,
  GetResDataSkeletonResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import type {
  NodeResponseLocatorContext,
  NodeResponseLocatorScope
} from '@fastgpt/service/core/chat/nodeResponseLocator';
import * as projection from '@fastgpt/service/core/chat/responseProjection';
import { sanitizeOutLinkError } from '@fastgpt/service/core/workflow/transport/errors';
import z from 'zod';

type BaseQuery = GetResDataQueryRuntimeType;
type LoadContext = {
  scope: NodeResponseLocatorScope & { fallbackResponseData?: readonly unknown[] };
  locatorContext: NodeResponseLocatorContext;
};
type Req<Q extends BaseQuery, M extends 'legacy' | 'skeleton' | 'node'> = {
  req: ApiRequestProps;
  querySchema: z.ZodType<Q>;
  mode: M;
  authApiKey?: boolean;
  load: (ctx: LoadContext, query: Q) => Promise<chatType.ChatHistoryItemResSkeletonType[]>;
};
/** 统一鉴权、消息归属、加载与 4 分支权限裁剪/读侧校验（全量、骨架与单节点三路由共享）。 */
export async function handleResDataRequest<Q extends BaseQuery>(
  p: Req<Q, 'skeleton'>
): Promise<GetResDataSkeletonResponseType>;
export async function handleResDataRequest<Q extends BaseQuery>(
  p: Req<Q, 'node'>
): Promise<GetResDataNodeResponseType>;
export async function handleResDataRequest<Q extends BaseQuery>(
  p: Req<Q, 'legacy'>
): Promise<chatType.ChatHistoryItemResType[]>;
export async function handleResDataRequest<Q extends BaseQuery>(
  params: Req<Q, 'legacy' | 'skeleton' | 'node'>
) {
  const { req, querySchema, mode, authApiKey = true, load } = params;
  const { query } = parseApiInput({ req, querySchema });
  const { sourceType, chatId, dataId, outLinkAuthData } = query;
  if (!chatId || !dataId) return [];
  const auth = await authChatTargetCrud({ ...query, req, authToken: true, authApiKey });
  const { sourceId } = auth;
  const isOutLink = auth.authType === AuthUserTypeEnum.outLink || Boolean(outLinkAuthData?.shareId);
  const guard = <T>(promise: Promise<T>) =>
    isOutLink ? promise.catch((err) => Promise.reject(sanitizeOutLinkError(err))) : promise;

  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const target = { sourceType, sourceId, chatId, dataId };
  const chatData = await guard(chatItemRepo.findAiInlineResponseByDataId(target));
  if (chatData?.obj !== ChatRoleEnum.AI) return [];
  const fallbackResponseData = Array.isArray(chatData.responseData)
    ? chatData.responseData
    : Object.hasOwn(chatData, 'responseData')
      ? []
      : undefined;
  const loadAppType = () =>
    isOutLink && auth.sourceType === ChatSourceTypeEnum.app
      ? (auth.app?.type ?? injectRepo(AppRepoToken).findTypeById({ id: sourceId }))
      : null;
  const loadAiValue = () =>
    isOutLink && auth.showCite && auth.showFullText === false
      ? chatItemRepo.findByDataId({
          ...target,
          obj: ChatRoleEnum.AI,
          includeDeleted: true,
          fields: ['obj', 'value']
        })
      : null;
  const [appType, aiValueItem] = await guard(Promise.all([loadAppType(), loadAiValue()]));
  const accessScope: NodeResponseLocatorContext['accessScope'] = !isOutLink
    ? 'internal'
    : appType === AppTypeEnum.workflowTool
      ? 'outLinkPlugin'
      : 'outLinkPublic';
  const scope = { sourceType, sourceId, chatId, chatItemDataId: dataId, fallbackResponseData };
  const nodeResponses = await guard(
    load({ scope, locatorContext: { teamId: auth.teamId, accessScope } }, query)
  );
  if (accessScope === 'internal') {
    const safe = projection.stripInternalQuoteFieldsFromNodeResponses(nodeResponses);
    const result = auth.canWrite === false ? stripModerationRecordsFromNodeResponses(safe) : safe;
    const schema =
      mode === 'skeleton'
        ? chatType.ChatHistoryItemResSkeletonReadSchema
        : chatType.ChatHistoryItemResReadSchema;
    return mode === 'legacy' ? result : z.array(schema).parse(result);
  }
  const quoteAccess = {
    responseDetail: auth.showCite,
    showFullText: auth.showFullText,
    canDownloadSource: auth.canDownloadSource,
    ...(auth.showFullText === false ? { aiResponseValue: aiValueItem?.value ?? [] } : {})
  };
  try {
    if (accessScope === 'outLinkPlugin') {
      const keepOffloaded = mode !== 'legacy';
      const schema = keepOffloaded
        ? chatType.OutLinkPluginResDataSkeletonReadResponseSchema
        : chatType.OutLinkPluginResDataReadResponseSchema;
      return schema.parse(
        projection.filterOutLinkPluginNodeResponseData({
          nodeResponses,
          ...quoteAccess,
          keepOffloaded
        })
      );
    }
    const publicNodes = projection.filterPublicNodeResponseData({
      ...quoteAccess,
      isOutLink: true,
      nodeRespones: nodeResponses
    });
    return mode === 'legacy'
      ? publicNodes
      : z.array(chatType.PublicNodeResponseReadSchema).parse(publicNodes);
  } catch (error) {
    throw sanitizeOutLinkError(error);
  }
}
