import z from 'zod';

const TEAM_MEMBER_NAME_MAX_LENGTH = 20;

/** 成员名的统一交互式校验规则。 */
export const TeamMemberNameSchema = z
  .string()
  .trim()
  .min(1, '成员名不能为空')
  .max(TEAM_MEMBER_NAME_MAX_LENGTH, '成员名长度不能超过 20 个字符');

export type TeamMemberName = z.infer<typeof TeamMemberNameSchema>;

/** 按 UTF-16 长度上限安全截断字符串，避免在代理对中间切断。 */
const truncateTeamMemberName = (value: string, maxLength = TEAM_MEMBER_NAME_MAX_LENGTH): string => {
  if (value.length <= maxLength) return value;
  let result = '';
  for (const char of value) {
    if (result.length + char.length > maxLength) break;
    result += char;
  }
  return result;
};

/** 将交互式成员名规范化并在非法输入时抛出参数错误。 */
export const normalizeTeamMemberName = (memberName: unknown): TeamMemberName =>
  TeamMemberNameSchema.parse(memberName);

/** 仅返回满足 1..20 字符强校验的成员名（保持同步模式等既有入口语义不变）。 */
export const getValidTeamMemberName = (memberName: unknown): TeamMemberName | undefined => {
  const result = TeamMemberNameSchema.safeParse(memberName);
  return result.success ? result.data : undefined;
};

/**
 * 规范化非同步模式下的外部传入或兜底写入成员名：
 * 先 trim，超过 20 字符按代理对安全截断后再 trim，非空则返回合法成员名，否则返回 undefined。
 */
export const normalizeExternalTeamMemberName = (
  memberName: unknown
): TeamMemberName | undefined => {
  if (typeof memberName !== 'string') return undefined;
  const trimmed = memberName.trim();
  if (!trimmed) return undefined;
  const truncated = truncateTeamMemberName(trimmed).trim();
  const result = TeamMemberNameSchema.safeParse(truncated);
  return result.success ? result.data : undefined;
};
