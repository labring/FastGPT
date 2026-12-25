export enum HeaderSecretTypeEnum {
  None = 'None',
  Bearer = 'Bearer',
  Basic = 'Basic',
  Custom = 'Custom'
}

/** 面向客户端编辑态的 write-only 凭据占位标记，表示凭据已配置但不暴露真实密文。 */
export const SecretMaskedValue = '__FASTGPT_SECRET_MASKED__';
