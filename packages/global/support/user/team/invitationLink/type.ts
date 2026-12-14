import { optionalFallbackEnum, strictEnum } from '../../../../common/zod/enum';

export const InvitationUsedTimesLimitEnum = {
  once: 1,
  unlimited: -1
} as const;

/** 邀请链接使用次数限制写契约：创建与接受路径严禁静默降级，防止旧实例绕过未知次数策略。 */
export const InvitationUsedTimesLimitWriteSchema = strictEnum(InvitationUsedTimesLimitEnum, {
  reason: '邀请链接使用次数限制在创建与接受流程不可静默降级，防止旧实例绕过未知次数策略'
});

/** 邀请链接使用次数限制数字枚举读契约：未知数值降级为 `undefined`，严禁落成字符串 `'unknown'`。 */
export const InvitationUsedTimesLimitReadSchema = optionalFallbackEnum(
  InvitationUsedTimesLimitEnum
);
