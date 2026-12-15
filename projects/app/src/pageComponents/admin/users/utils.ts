import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { UserStatusWriteSchema, type UserStatusReadType } from '@fastgpt/global/support/user/type';
import { isAccountCancellationAnonymizedUsername } from '@fastgpt/global/support/user/account/cancellation/utils';

type AdminUserStatusTagMeta = {
  colorSchema: 'green' | 'yellow' | 'red' | 'gray';
  labelKey: ReturnType<typeof i18nT>;
};

const ADMIN_USER_STATUS_TAG_MAP: Record<UserStatusEnum | 'cancelled', AdminUserStatusTagMeta> = {
  [UserStatusEnum.active]: {
    colorSchema: 'green',
    labelKey: i18nT('admin:user_status_active')
  },
  [UserStatusEnum.inactive]: {
    colorSchema: 'yellow',
    labelKey: i18nT('admin:user_status_inactive')
  },
  [UserStatusEnum.forbidden]: {
    colorSchema: 'red',
    labelKey: i18nT('admin:user_status_forbidden')
  },
  cancelled: {
    colorSchema: 'gray',
    labelKey: i18nT('admin:user_status_cancelled')
  }
};

/** 管理端用户列表状态筛选选项（含只读虚拟状态 cancelled），与状态标签共用同一文案源。 */
export const ADMIN_USER_STATUS_FILTER_OPTIONS = [
  {
    value: UserStatusEnum.active,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.active].labelKey
  },
  {
    value: UserStatusEnum.inactive,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.inactive].labelKey
  },
  {
    value: UserStatusEnum.forbidden,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.forbidden].labelKey
  },
  {
    value: 'cancelled' as const,
    labelKey: ADMIN_USER_STATUS_TAG_MAP.cancelled.labelKey
  }
] as const;

/** 管理端「编辑用户」弹窗可选状态列表（仅包含可写入的 UserStatusEnum，不含只读虚拟状态 cancelled）。 */
export const ADMIN_USER_EDIT_STATUS_OPTIONS = [
  {
    value: UserStatusEnum.active,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.active].labelKey
  },
  {
    value: UserStatusEnum.forbidden,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.forbidden].labelKey
  },
  {
    value: UserStatusEnum.inactive,
    labelKey: ADMIN_USER_STATUS_TAG_MAP[UserStatusEnum.inactive].labelKey
  }
] as const;

/** 推导管理端用户列表的状态标签元信息；跨版本未知状态中性回退为 `common:UnKnow`。 */
export const resolveAdminUserStatusTag = ({
  username,
  status
}: {
  username: string;
  status: UserStatusReadType | string;
}): AdminUserStatusTagMeta => {
  if (isAccountCancellationAnonymizedUsername(username)) {
    return ADMIN_USER_STATUS_TAG_MAP.cancelled;
  }
  if (status in ADMIN_USER_STATUS_TAG_MAP) {
    return ADMIN_USER_STATUS_TAG_MAP[status as keyof typeof ADMIN_USER_STATUS_TAG_MAP];
  }
  return {
    colorSchema: 'gray',
    labelKey: i18nT('common:UnKnow')
  };
};

/** 编辑用户表单提交前过滤非写集合状态：原状态为未知且管理员未改选时省略 `status` 避免 400。 */
export const normalizeAdminUserEditStatus = (status: unknown): UserStatusEnum | undefined => {
  const parsed = UserStatusWriteSchema.safeParse(status);
  return parsed.success ? parsed.data : undefined;
};
