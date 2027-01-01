import { type ErrorHttpStatus, type ErrType } from '../errorCode';
import { i18nT } from '../../i18n/utils';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '../../../core/plugin/moderation/constants';
/* dataset: 504000 */
export enum ChatErrEnum {
  unAuthChat = 'unAuthChat',
  chatIsGenerating = 'chatIsGenerating',
  chatEntryModerationBlocked = 'chatEntryModerationBlocked',
  chatInterruptExpired = 'chatInterruptExpired',
  chatInterruptVersionChanged = 'chatInterruptVersionChanged',
  chatFileExpired = 'chatFileExpired',
  chatItemNotFound = 'chatItemNotFound'
}
const errList: Array<{
  statusText: ChatErrEnum;
  message: string;
  httpStatus: ErrorHttpStatus;
}> = [
  {
    statusText: ChatErrEnum.unAuthChat,
    message: i18nT('common:code_error.chat_error.un_auth'),
    httpStatus: 403
  },
  {
    statusText: ChatErrEnum.chatIsGenerating,
    message: i18nT('common:code_error.chat_error.chat_generating'),
    httpStatus: 409
  },
  {
    statusText: ChatErrEnum.chatEntryModerationBlocked,
    message: MODERATION_BLOCKED_ERROR_MESSAGE,
    httpStatus: 400
  },
  {
    statusText: ChatErrEnum.chatInterruptExpired,
    message: i18nT('chat:interactive.error.expired'),
    httpStatus: 409
  },
  {
    statusText: ChatErrEnum.chatInterruptVersionChanged,
    message: i18nT('chat:interactive.error.version_changed'),
    httpStatus: 409
  },
  {
    statusText: ChatErrEnum.chatFileExpired,
    message: i18nT('chat:file_expired_reupload'),
    httpStatus: 404
  },
  {
    statusText: ChatErrEnum.chatItemNotFound,
    message: i18nT('common:code_error.chat_error.chat_item_not_found'),
    httpStatus: 404
  }
];
export default errList.reduce((acc, cur, index) => {
  return {
    ...acc,
    [cur.statusText]: {
      code: 504000 + index,
      statusText: cur.statusText,
      message: cur.message,
      data: null,
      httpStatus: cur.httpStatus
    }
  };
}, {} as ErrType<`${ChatErrEnum}`>);
