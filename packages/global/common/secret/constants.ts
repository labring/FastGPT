export enum HeaderSecretTypeEnum {
  None = 'None',
  Bearer = 'Bearer',
  Basic = 'Basic',
  Custom = 'Custom'
}

/**
 * 脱敏返回的非空密文占位符，保证前端表单保持“已配置”状态且不暴露真实 AES-GCM 密文。
 */
export const MASKED_SECRET_VALUE = '********';
