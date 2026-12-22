import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isS3ObjectKey } from '../../utils';

/**
 * 判断临时文件 key 是否属于指定团队。
 */
export function isAuthorizedTempFileS3Key({ key, teamId }: { key: string; teamId: string }) {
  if (!isS3ObjectKey(key, 'temp') || !teamId) return false;
  const [, keyTeamId, ...filenameParts] = key.split('/');
  if (!keyTeamId || filenameParts.join('/').length === 0) return false;
  return normalizeEntityId(keyTeamId) === normalizeEntityId(String(teamId));
}
