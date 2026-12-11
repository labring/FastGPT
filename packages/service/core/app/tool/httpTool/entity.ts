import type { AppDTO, AppPartialDTO } from '@fastgpt/dal/db/repos/app/repo.type';
import { getProjectedAppToolsets } from '../../controller';

export const getHttpToolsets = async (params: {
  teamId: string;
  ids: string[];
  field?: Record<string, boolean>;
}): Promise<(AppDTO | AppPartialDTO)[]> => getProjectedAppToolsets(params);
