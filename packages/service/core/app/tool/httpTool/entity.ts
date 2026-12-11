import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import {
  AppFieldNames,
  type AppDTO,
  type AppField,
  type AppPartialDTO
} from '@fastgpt/dal/db/repos/app/repo.type';

const APP_FIELD_SET = new Set<string>(AppFieldNames);

const resolveProjectedFields = (field: Record<string, boolean>): AppField[] => {
  const fields = Object.entries(field)
    .filter(([key, enabled]) => enabled && APP_FIELD_SET.has(key))
    .map(([key]) => key as AppField);
  if (!fields.includes('publishedVersionId')) {
    fields.push('publishedVersionId');
  }
  return fields;
};

export const getHttpToolsets = async ({
  teamId,
  ids,
  field
}: {
  teamId: string;
  ids: string[];
  field?: Record<string, boolean>;
}): Promise<(AppDTO | AppPartialDTO)[]> => {
  const appRepo = injectRepo(AppRepoToken);
  if (!field) {
    return appRepo.listByTeamAndIds({ teamId, ids });
  }
  return appRepo.listPartialByTeamAndIds({
    teamId,
    ids,
    fields: resolveProjectedFields(field)
  });
};
