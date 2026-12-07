import { POST } from '@/web/common/api/request';
import type {
  GetFeedbackRecordIdsBodyType,
  GetFeedbackRecordIdsResponseType,
  UpdateUserFeedbackBodyType,
  UpdateFeedbackReadStatusBodyType,
  AdminUpdateFeedbackBodyType,
  CloseCustomFeedbackBodyType
} from '@fastgpt/global/openapi/core/chat/feedback/api';

/* Get feedback record IDs */
export const getFeedbackRecordIds = (data: GetFeedbackRecordIdsBodyType) =>
  POST<GetFeedbackRecordIdsResponseType>({ url: '/core/chat/feedback/getFeedbackRecordIds', data });

/* Update user feedback */
export const updateChatUserFeedback = (data: UpdateUserFeedbackBodyType) =>
  POST({ url: '/core/chat/feedback/updateUserFeedback', data });

/* Update admin feedback */
export const updateChatAdminFeedback = (data: AdminUpdateFeedbackBodyType) =>
  POST({ url: '/core/chat/feedback/adminUpdate', data });

/* Close custom feedback */
export const closeCustomFeedback = (data: CloseCustomFeedbackBodyType) =>
  POST({ url: '/core/chat/feedback/closeCustom', data }).catch();

/* Update feedback read status */
export const updateFeedbackReadStatus = (data: UpdateFeedbackReadStatusBodyType) =>
  POST({ url: '/core/chat/feedback/updateFeedbackReadStatus', data });
