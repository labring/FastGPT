import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppDTO, CreateAppWriteInput } from '@fastgpt/dal/db/repos/app/repo.type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetDTO } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { initTeamFreePlan } from '@fastgpt/service/support/wallet/sub/utils';

export type SeededTestTeamMember = {
  userId: string;
  teamId: string;
  tmbId: string;
  username: string;
  isRoot: false;
};

/**
 * 通过 DAL 仓储（兼容 MongoDB 与 OceanBase）创建测试用户、团队与成员夹具。
 *
 * - 供 `WP 3.1b`（`packages/service/test/**`）、`WP 3.1c`（`projects/app/test/**` 与根 `test/**`）
 *   与 `WP 3.1d`（`pro/admin/test/**`）并行脱 Mongo 复用；
 * - 未传 `username` 时自动生成唯一标识，避免并发用例撞唯一键；
 * - 传入 `teamId` 时直接加入既有团队，不重复建团队/默认组/免费套餐；
 * - 全部读写透传可选 `tx?: DbSession`，支持在事务内造数与回滚验证。
 */
export const seedTestTeamMember = async (
  params: {
    username?: string;
    password?: string;
    teamId?: string;
    teamName?: string;
    memberName?: string;
    role?: TeamMemberRoleEnum;
    initFreePlan?: boolean;
    tx?: DbSession;
  } = {}
): Promise<SeededTestTeamMember> => {
  const {
    username = `test_user_${createEntityId().slice(0, 12)}`,
    password = '123456',
    teamId,
    teamName = username,
    memberName = username,
    role,
    initFreePlan = true,
    tx
  } = params;
  const resolvedRole = role ?? (teamId === undefined ? TeamMemberRoleEnum.owner : undefined);

  const user = await injectRepo(UserRepoToken).create({
    data: { username, password },
    tx
  });

  const resolvedTeamId = await (async (): Promise<string> => {
    if (teamId !== undefined) {
      return teamId;
    }
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: teamName,
        ownerId: user._id
      },
      tx
    });
    if (initFreePlan) {
      await initTeamFreePlan({
        teamId: team._id,
        tx
      });
    }
    await injectRepo(MemberGroupRepoToken).create({
      data: {
        teamId: team._id,
        name: DefaultGroupName,
        ...(team.avatar !== undefined ? { avatar: team.avatar } : {})
      },
      tx
    });
    return team._id;
  })();

  const tmb = await injectRepo(TeamMemberRepoToken).create({
    data: {
      teamId: resolvedTeamId,
      userId: user._id,
      name: memberName,
      nameSortKey: buildTeamMemberNameSortKey(memberName),
      status: TeamMemberStatusEnum.active,
      ...(resolvedRole !== undefined ? { role: resolvedRole } : {})
    },
    tx
  });

  return {
    userId: user._id,
    teamId: tmb.teamId,
    tmbId: tmb._id,
    username,
    isRoot: false
  };
};

/**
 * 通过 `AppRepoToken`（兼容 MongoDB 与 OceanBase）创建测试应用/文件夹。
 */
export const seedTestApp = async (params: {
  teamId: string;
  tmbId: string;
  name?: string;
  type?: CreateAppWriteInput['type'];
  version?: CreateAppWriteInput['version'];
  parentId?: CreateAppWriteInput['parentId'];
  tx?: DbSession;
}): Promise<AppDTO> => {
  const {
    teamId,
    tmbId,
    name = `test_app_${createEntityId().slice(0, 8)}`,
    type = AppTypeEnum.simple,
    version = 'v2',
    parentId,
    tx
  } = params;

  return injectRepo(AppRepoToken).create({
    data: {
      teamId,
      tmbId,
      name,
      type,
      version,
      ...(parentId !== undefined ? { parentId } : {})
    },
    tx
  });
};

export type SeededTestDatasetAndCollection = {
  dataset: DatasetDTO;
  collection: DatasetCollectionDTO;
  scope: {
    teamId: string;
    tmbId: string;
    datasetId: string;
    collectionId: string;
  };
};

/**
 * 通过 `DatasetRepoToken` 与 `DatasetCollectionRepoToken`（兼容 MongoDB 与 OceanBase）创建测试知识库与集合。
 */
export const seedTestDatasetAndCollection = async (params: {
  teamId: string;
  tmbId: string;
  datasetName?: string;
  collectionName?: string;
  collectionType?: DatasetCollectionTypeEnum;
  tx?: DbSession;
}): Promise<SeededTestDatasetAndCollection> => {
  const {
    teamId,
    tmbId,
    datasetName = `test_dataset_${createEntityId().slice(0, 8)}`,
    collectionName = `test_collection_${createEntityId().slice(0, 8)}`,
    collectionType = DatasetCollectionTypeEnum.file,
    tx
  } = params;

  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId,
      name: datasetName
    },
    tx
  });

  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        tmbId,
        datasetId: dataset._id,
        name: collectionName,
        nameSortKey: buildDatasetCollectionNameSortKey(collectionName),
        type: collectionType
      }
    ],
    tx
  });

  return {
    dataset,
    collection,
    scope: {
      teamId,
      tmbId,
      datasetId: dataset._id,
      collectionId: collection._id
    }
  };
};
