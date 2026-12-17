import { ChatIdSchema } from '../../../core/chat/schema';
import { fallbackEnum, strictEnum } from '../../zod/enum';
import { TrackEnum } from './constants';
import { z } from 'zod';

export const TrackEventWriteSchema = strictEnum(TrackEnum, {
  reason: '埋点写入事件类型强校验，与数据库枚举约束对齐，拒绝写入未声明埋点事件'
});

/** 埋点事件类型读契约：兼容历史已废弃或滚动升级新增埋点事件，未命中时安全回退为 `'unknown'`。 */
export const TrackEventReadSchema = fallbackEnum(TrackEnum);

const WorkflowBuilderTrackEventWriteSchema = strictEnum(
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
  {
    reason: '工作流辅助生成服务端链路埋点写载荷白名单，拒绝非法事件进入埋点写入'
  }
);

/** 服务端链路事件只保存可信身份和事件类型，每次调用对应一条独立记录。 */
export const WorkflowBuilderTrackDataSchema = z.object({
  teamId: z.string(),
  tmbId: z.string(),
  appId: z.string(),
  chatId: ChatIdSchema,
  event: WorkflowBuilderTrackEventWriteSchema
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
