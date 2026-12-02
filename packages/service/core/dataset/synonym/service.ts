import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import type {
  ActivateDatasetSynonymVersionWriteInput,
  CreateDatasetSynonymWriteInput,
  DatasetSynonymDeleteScope,
  DatasetSynonymDomainDTO,
  DatasetSynonymRepository,
  DisableDatasetSynonymVersionWriteInput
} from '@fastgpt/dal/db/repos/datasetSynonym/repo.type';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import type {
  CreateDatasetSynonymMappingWriteInput,
  DatasetSynonymMappingDomainDTO,
  DatasetSynonymMappingRepository
} from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type DatasetSynonymServiceDeps = {
  synonymRepo?: DatasetSynonymRepository;
  mappingRepo?: DatasetSynonymMappingRepository;
};

/** 知识库同义词领域服务（通过构造函数一次性注入双仓储代理，隔离持久化方言与生命周期）。 */
export class DatasetSynonymService {
  private readonly synonymRepo: DatasetSynonymRepository;
  private readonly mappingRepo: DatasetSynonymMappingRepository;

  constructor(deps: DatasetSynonymServiceDeps = {}) {
    this.synonymRepo = deps.synonymRepo ?? injectRepo(DatasetSynonymRepoToken);
    this.mappingRepo = deps.mappingRepo ?? injectRepo(DatasetSynonymMappingRepoToken);
  }

  getConfigById(params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    return this.synonymRepo.findById(params);
  }

  getConfig(params: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    return this.synonymRepo.findByTeamAndDataset(params);
  }

  createConfig(params: {
    data: CreateDatasetSynonymWriteInput;
    tx?: DbSession;
  }): Promise<DatasetSynonymDomainDTO> {
    return this.synonymRepo.create(params);
  }

  activateVersion(params: {
    data: ActivateDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.activateVersion(params);
  }

  disableVersion(params: {
    data: DisableDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.disableVersion(params);
  }

  pullEmptyVersions(params: {
    id: string;
    teamId: string;
    datasetId: string;
    expectedVersion: number;
    versions: readonly number[];
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.pullEmptyVersions(params);
  }

  getMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    return this.mappingRepo.listByVersion(params);
  }

  searchMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    search?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: DatasetSynonymMappingDomainDTO[] }> {
    return this.mappingRepo.searchPage(params);
  }

  countMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    return this.mappingRepo.count(params);
  }

  createMappings(params: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    return this.mappingRepo.createMany(params);
  }

  deleteMappingsBelowVersion(params: {
    teamId: string;
    datasetId: string;
    beforeVersion: number;
    tx?: DbSession;
  }): Promise<number> {
    return this.mappingRepo.deleteBelowVersion(params);
  }

  async deleteByDatasets(
    params: DatasetSynonymDeleteScope & { tx?: DbSession }
  ): Promise<{ deletedConfigs: number; deletedMappings: number }> {
    const deletedMappings = await this.mappingRepo.deleteByDatasets(params);
    const deletedConfigs = await this.synonymRepo.deleteByDatasets(params);
    return { deletedConfigs, deletedMappings };
  }
}

export const datasetSynonymService = new DatasetSynonymService();
