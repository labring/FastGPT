/** 仅用于节点详情中明确声明为密码的字段，按 Unicode 码点保留长密码的首尾。 */
export const maskSecretValue = (value: unknown) => {
  const chars = typeof value === 'string' ? Array.from(value) : [];
  return chars.length >= 5 ? chars[0] + '***' + chars.at(-1) : '***';
};
