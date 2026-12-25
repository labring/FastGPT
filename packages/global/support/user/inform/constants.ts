export enum InformLevelEnum {
  'common' = 'common',
  'important' = 'important',
  'emergency' = 'emergency'
}

export enum ModelDeprecationInformChannelEnum {
  inApp = 'inApp',
  sms = 'sms',
  email = 'email'
}

export enum ModelDeprecationInformRunKindEnum {
  delivery = 'delivery',
  retry = 'retry'
}

export enum ModelDeprecationInformRunStatusEnum {
  scheduled = 'scheduled',
  running = 'running',
  completed = 'completed',
  failed = 'failed',
  interrupted = 'interrupted',
  terminated = 'terminated',
  skipped = 'skipped'
}

export enum ModelDeprecationInformFailureStatusEnum {
  unresolved = 'unresolved',
  resolved = 'resolved',
  superseded = 'superseded',
  notApplicable = 'not_applicable'
}

export const InformLevelMap = {
  [InformLevelEnum.common]: {
    label: '普通'
  },
  [InformLevelEnum.important]: {
    label: '重要'
  },
  [InformLevelEnum.emergency]: {
    label: '紧急'
  }
};

export enum SendInformTemplateCodeEnum {
  /** @deprecated 旧自助注册已移除，保留枚举值仅用于兼容历史通知数据。 */
  REGISTER = 'REGISTER', // 注册
  RESET_PASSWORD = 'RESET_PASSWORD', // 重置密码
  CHANGE_PASSWORD = 'CHANGE_PASSWORD', // 修改密码
  BIND_NOTIFICATION = 'BIND_NOTIFICATION', // 绑定通知
  ACCOUNT_CANCELLATION_CODE = 'ACCOUNT_CANCELLATION_CODE', // 账号注销验证码
  ACCOUNT_CANCELLATION_TEAM_SUBMITTED = 'ACCOUNT_CANCELLATION_TEAM_SUBMITTED', // 团队注销通知
  ACCOUNT_CANCELLATION_7D = 'ACCOUNT_CANCELLATION_7D',
  ACCOUNT_CANCELLATION_1D = 'ACCOUNT_CANCELLATION_1D',
  ACCOUNT_CANCELLATION_TODAY = 'ACCOUNT_CANCELLATION_TODAY',
  LOGIN = 'LOGIN', // 登录二次验证

  EXPIRE_SOON = 'EXPIRE_SOON', // 即将过期
  EXPIRED = 'EXPIRED', // 已过期
  FREE_CLEAN = 'FREE_CLEAN', // 免费版清理

  POINTS_THIRTY_PERCENT_REMAIN = 'POINTS_THIRTY_PERCENT_REMAIN', // 积分30%剩余
  POINTS_LOW = 'POINTS_LOW', // 积分余量达到提醒阈值
  POINTS_TEN_PERCENT_REMAIN = 'POINTS_TEN_PERCENT_REMAIN', // 积分10%剩余
  LACK_OF_POINTS = 'LACK_OF_POINTS', // 积分不足

  DATASET_INDEX_NO_REMAIN = 'DATASET_INDEX_NO_REMAIN', // 数据集索引0剩余
  DATASET_INDEX_TEN_PERCENT_REMAIN = 'DATASET_INDEX_TEN_PERCENT_REMAIN', // 数据集索引10%剩余
  DATASET_INDEX_THIRTY_PERCENT_REMAIN = 'DATASET_INDEX_THIRTY_PERCENT_REMAIN', // 数据集索引30%剩余

  MANAGE_RENAME = 'MANAGE_RENAME', // 管理员重命名
  TEAM_RESOURCE_HANDOVER = 'TEAM_RESOURCE_HANDOVER', // 团队成员离职资源交接
  MODEL_DEPRECATION = 'MODEL_DEPRECATION', // 模型下架提醒
  CUSTOM = 'CUSTOM' // 自定义
}
