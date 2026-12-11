import { i18nT } from '../../../../common/i18n/utils';
/**
 * 系统插件密钥来源
 */
export enum SystemToolSecretInputTypeEnum {
  /** 系统密钥 */
  system = 'system',
  /** 团队/个人托管命名密钥（通过 secretId 引用，可见性由密钥自身分享范围决定） */
  team = 'team',
  /**
   * 自定义的（临时密钥）
   */
  manual = 'manual'
}

/**
 * 显式未激活态（复制/导入/脱敏导出清除原绑定后持久化）。
 * 复用既有 `manual` 判别值并附带 `unconfigured: true` 标记，而非引入新枚举值：
 * - 新版运行时与前端通过 `isUnconfiguredSystemToolInputConfig` 精确识别为显式未激活态，区别于历史缺省；
 * - 旧版（v4.18.1）在同库滚动升级或回滚窗口读取时落入 `manual` 分支且 `value` 为空，绝不回退平台系统密钥或产生系统密钥计费。
 */
export const UNCONFIGURED_SYSTEM_TOOL_INPUT_CONFIG = {
  type: SystemToolSecretInputTypeEnum.manual,
  value: {},
  unconfigured: true
} as const;

export const SystemToolSecretInputTypeMap: Record<
  SystemToolSecretInputTypeEnum,
  { text: ReturnType<typeof i18nT> }
> = {
  [SystemToolSecretInputTypeEnum.system]: {
    text: i18nT('common:System')
  },
  [SystemToolSecretInputTypeEnum.team]: {
    text: i18nT('common:Team')
  },
  [SystemToolSecretInputTypeEnum.manual]: {
    text: i18nT('common:Manual')
  }
};

export enum SystemToolSystemSecretStatusEnum {
  none = 'none',
  configured = 'configured',
  unconfigured = 'unconfigured'
}

/** 管理员配置页使用的 write-only 标记，表示该字段已有系统密钥但不回显密文。 */
export const SystemToolSecretMaskedValue = '__FASTGPT_SYSTEM_SECRET_MASKED__';

/** 插件输出字段声明为模型可消费的多模态内容。 */
export const MODEL_CONTENT_SCHEMA_META_KEY = 'x-fastgpt-output-kind' as const;
export const MODEL_CONTENT_SCHEMA_KIND = 'model-content' as const;
