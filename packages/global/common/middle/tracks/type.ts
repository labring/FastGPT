import { ChatIdSchema } from '../../../core/chat/schema';
import { strictEnum } from '../../zod/enum';
import { TrackEnum } from './constants';
import { z } from 'zod';

/** 服务端链路事件只保存可信身份和事件类型，每次调用对应一条独立记录。 */
export const WorkflowBuilderTrackDataSchema = z.object({
  teamId: z.string(),
  tmbId: z.string(),
  appId: z.string(),
  chatId: ChatIdSchema,
  event: strictEnum(
    [
      TrackEnum.workflowBuilderMessageAccepted,
      TrackEnum.workflowBuilderPreviewGenerated,
      TrackEnum.workflowBuilderPreviewConfirm,
      TrackEnum.workflowBuilderPreviewRevise,
      TrackEnum.workflowBuilderPreviewCancel,
      TrackEnum.workflowBuilderResultReady,
      TrackEnum.workflowBuilderBuildFailed,
      TrackEnum.workflowBuilderApplyRequested,
      TrackEnum.workflowBuilderApplyFailed,
      TrackEnum.workflowBuilderApplySucceeded
    ],
    { reason: '服务端工作流构建链路埋点事件写契约强校验' }
  )
});
export type WorkflowBuilderTrackData = z.infer<typeof WorkflowBuilderTrackDataSchema>;

/** 团队业务事件通过团队和成员定位。 */
export type PushTrackTeamType = {
  teamId: string;
  tmbId: string;
  uid?: never;
};

/** 账号级事件只通过全局用户定位，与团队成员身份互斥。 */
export type PushTrackUserType = {
  uid: string;
  teamId?: never;
  tmbId?: never;
};
