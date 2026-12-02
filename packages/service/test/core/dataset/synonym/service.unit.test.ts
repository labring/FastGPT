import { describe, expect, it, vi } from 'vitest';
import type {
  DatasetSynonymDomainDTO,
  DatasetSynonymRepository
} from '@fastgpt/dal/db/repos/datasetSynonym/repo.type';
import type {
  DatasetSynonymMappingDomainDTO,
  DatasetSynonymMappingRepository
} from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetSynonymService,
  datasetSynonymService
} from '@fastgpt/service/core/dataset/synonym/service';

const TEAM_ID = '507f1f77bcf86cd799439011';
const DATASET_ID = '507f1f77bcf86cd799439012';
const SYNONYM_ID = '507f1f77bcf86cd799439013';
const UPLOADER_ID = '507f1f77bcf86cd799439014';
const MAPPING_ID = '507f1f77bcf86cd799439015';
const LOGICAL_MAPPING_ID = '507f1f77bcf86cd799439016';

const createTx = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: { id: 'unit-tx' }
  }).session;

const createSampleConfig = (): DatasetSynonymDomainDTO => ({
  _id: SYNONYM_ID,
  teamId: TEAM_ID,
  datasetId: DATASET_ID,
  fileName: 'synonyms.csv',
  size: 128,
  uploadTime: new Date('2026-01-01T00:00:00.000Z'),
  uploaderId: UPLOADER_ID,
  version: 2,
  enabled: true,
  emptyVersions: [1],
  schemaVersion: DatasetSynonymSchemaVersion,
  updateTime: new Date('2026-01-01T00:00:00.000Z')
});

const createSampleMapping = (): DatasetSynonymMappingDomainDTO => ({
  _id: MAPPING_ID,
  logicalMappingId: LOGICAL_MAPPING_ID,
  teamId: TEAM_ID,
  datasetId: DATASET_ID,
  synonymFileId: SYNONYM_ID,
  fileVersion: 2,
  standardizedTerm: 'FastGPT',
  normalizedStandardizedTerm: 'fastgpt',
  synonymTerms: ['FG', '快GPT'],
  normalizedSynonymTerms: ['fg', '快gpt'],
  allTerms: 'FastGPT FG 快GPT',
  fingerprint: 'fp-1',
  createTime: new Date('2026-01-01T00:00:00.000Z'),
  updateTime: new Date('2026-01-01T00:00:00.000Z')
});

const createMockRepos = () => {
  const sampleConfig = createSampleConfig();
  const sampleMapping = createSampleMapping();

  const synonymRepo: DatasetSynonymRepository = {
    findById: vi.fn(async () => sampleConfig),
    findByTeamAndDataset: vi.fn(async () => sampleConfig),
    create: vi.fn(async () => sampleConfig),
    activateVersion: vi.fn(async () => true),
    disableVersion: vi.fn(async () => true),
    pullEmptyVersions: vi.fn(async () => true),
    deleteByDatasets: vi.fn(async () => 1)
  };

  const mappingRepo: DatasetSynonymMappingRepository = {
    listByVersion: vi.fn(async () => [sampleMapping]),
    searchPage: vi.fn(async () => ({ total: 1, list: [sampleMapping] })),
    count: vi.fn(async () => 1),
    createMany: vi.fn(async () => [sampleMapping]),
    deleteBelowVersion: vi.fn(async () => 3),
    deleteByDatasets: vi.fn(async () => 4)
  };

  return {
    synonymRepo,
    mappingRepo,
    sampleConfig,
    sampleMapping
  };
};

describe('DatasetSynonymService (unit)', () => {
  it('exposes singleton instance', () => {
    expect(datasetSynonymService).toBeInstanceOf(DatasetSynonymService);
  });

  it('delegates all synonym config operations with tx and read-replica flags', async () => {
    const { synonymRepo, mappingRepo, sampleConfig } = createMockRepos();
    const service = new DatasetSynonymService({ synonymRepo, mappingRepo });
    const tx = createTx();

    await expect(
      service.getConfigById({ id: SYNONYM_ID, tx, useReadReplica: true })
    ).resolves.toEqual(sampleConfig);
    expect(synonymRepo.findById).toHaveBeenCalledWith({
      id: SYNONYM_ID,
      tx,
      useReadReplica: true
    });

    await expect(
      service.getConfig({ teamId: TEAM_ID, datasetId: DATASET_ID, tx, useReadReplica: false })
    ).resolves.toEqual(sampleConfig);
    expect(synonymRepo.findByTeamAndDataset).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      tx,
      useReadReplica: false
    });

    const createPayload = {
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      fileName: 'synonyms.csv'
    };
    await expect(service.createConfig({ data: createPayload, tx })).resolves.toEqual(sampleConfig);
    expect(synonymRepo.create).toHaveBeenCalledWith({ data: createPayload, tx });

    const activatePayload = {
      id: SYNONYM_ID,
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      expectedVersion: 1,
      version: 2,
      fileName: 'v2.csv'
    };
    await expect(service.activateVersion({ data: activatePayload, tx })).resolves.toBe(true);
    expect(synonymRepo.activateVersion).toHaveBeenCalledWith({ data: activatePayload, tx });

    const disablePayload = {
      id: SYNONYM_ID,
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      expectedVersion: 2,
      version: 3
    };
    await expect(service.disableVersion({ data: disablePayload, tx })).resolves.toBe(true);
    expect(synonymRepo.disableVersion).toHaveBeenCalledWith({ data: disablePayload, tx });

    await expect(
      service.pullEmptyVersions({
        id: SYNONYM_ID,
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        expectedVersion: 3,
        versions: [1, 2],
        tx
      })
    ).resolves.toBe(true);
    expect(synonymRepo.pullEmptyVersions).toHaveBeenCalledWith({
      id: SYNONYM_ID,
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      expectedVersion: 3,
      versions: [1, 2],
      tx
    });
  });

  it('delegates all synonym mapping operations with tx and read-replica flags', async () => {
    const { synonymRepo, mappingRepo, sampleMapping } = createMockRepos();
    const service = new DatasetSynonymService({ synonymRepo, mappingRepo });
    const tx = createTx();

    await expect(
      service.getMappings({
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        fileVersion: 2,
        tx,
        useReadReplica: true
      })
    ).resolves.toEqual([sampleMapping]);
    expect(mappingRepo.listByVersion).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      fileVersion: 2,
      tx,
      useReadReplica: true
    });

    await expect(
      service.searchMappings({
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        fileVersion: 2,
        search: 'fast',
        offset: 10,
        limit: 25,
        tx,
        useReadReplica: false
      })
    ).resolves.toEqual({ total: 1, list: [sampleMapping] });
    expect(mappingRepo.searchPage).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      fileVersion: 2,
      search: 'fast',
      offset: 10,
      limit: 25,
      tx,
      useReadReplica: false
    });

    await expect(
      service.countMappings({
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        fileVersion: 2,
        tx,
        useReadReplica: true
      })
    ).resolves.toBe(1);
    expect(mappingRepo.count).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      fileVersion: 2,
      tx,
      useReadReplica: true
    });

    const items = [
      {
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        synonymFileId: SYNONYM_ID,
        fileVersion: 2,
        standardizedTerm: 'FastGPT',
        normalizedStandardizedTerm: 'fastgpt',
        synonymTerms: ['FG'],
        normalizedSynonymTerms: ['fg'],
        allTerms: 'FastGPT FG',
        fingerprint: 'fp-1'
      }
    ];
    await expect(service.createMappings({ items, tx })).resolves.toEqual([sampleMapping]);
    expect(mappingRepo.createMany).toHaveBeenCalledWith({ items, tx });

    await expect(
      service.deleteMappingsBelowVersion({
        teamId: TEAM_ID,
        datasetId: DATASET_ID,
        beforeVersion: 2,
        tx
      })
    ).resolves.toBe(3);
    expect(mappingRepo.deleteBelowVersion).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      beforeVersion: 2,
      tx
    });
  });

  it('deleteByDatasets deletes mappings before synonym configs sequentially', async () => {
    const callOrder: string[] = [];
    const { synonymRepo, mappingRepo } = createMockRepos();
    vi.mocked(mappingRepo.deleteByDatasets).mockImplementation(async () => {
      callOrder.push('mapping.deleteByDatasets');
      return 7;
    });
    vi.mocked(synonymRepo.deleteByDatasets).mockImplementation(async () => {
      callOrder.push('synonym.deleteByDatasets');
      return 2;
    });

    const service = new DatasetSynonymService({ synonymRepo, mappingRepo });
    const tx = createTx();

    const result = await service.deleteByDatasets({
      teamId: TEAM_ID,
      datasetIds: [DATASET_ID, '507f1f77bcf86cd799439019'],
      tx
    });

    expect(callOrder).toEqual(['mapping.deleteByDatasets', 'synonym.deleteByDatasets']);
    expect(mappingRepo.deleteByDatasets).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetIds: [DATASET_ID, '507f1f77bcf86cd799439019'],
      tx
    });
    expect(synonymRepo.deleteByDatasets).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetIds: [DATASET_ID, '507f1f77bcf86cd799439019'],
      tx
    });
    expect(result).toEqual({ deletedConfigs: 2, deletedMappings: 7 });
  });

  it('deleteByDatasets stops before deleting configs if mapping deletion rejects', async () => {
    const { synonymRepo, mappingRepo } = createMockRepos();
    vi.mocked(mappingRepo.deleteByDatasets).mockRejectedValueOnce(new Error('delete failed'));
    const service = new DatasetSynonymService({ synonymRepo, mappingRepo });

    await expect(
      service.deleteByDatasets({
        teamId: TEAM_ID,
        datasetId: DATASET_ID
      })
    ).rejects.toThrow('delete failed');

    expect(synonymRepo.deleteByDatasets).not.toHaveBeenCalled();
  });
});
