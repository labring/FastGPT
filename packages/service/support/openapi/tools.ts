import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { getLogger, LogCategories } from '../../common/logger';

const logger = getLogger(LogCategories.MODULE.OPENAPI.TOOLS);

export function updateApiKeyUsedTime(id: string) {
  try {
    void Promise.resolve(injectRepo(OpenApiRepoToken).touchLastUsedTime({ id })).catch((err) => {
      logger.error('Failed to update API key last used time', { apiKeyId: id, error: err });
    });
  } catch (err) {
    logger.error('Failed to update API key last used time', { apiKeyId: id, error: err });
  }
}

export function updateApiKeyUsage({
  apikey,
  totalPoints
}: {
  apikey: string;
  totalPoints: number;
}) {
  try {
    void Promise.resolve(
      injectRepo(OpenApiRepoToken).incrementUsagePointsByApiKey({
        apiKey: apikey,
        delta: totalPoints
      })
    ).catch((err) => {
      logger.error('Failed to update API key usage points', { totalPoints, error: err });
    });
  } catch (err) {
    logger.error('Failed to update API key usage points', { totalPoints, error: err });
  }
}
