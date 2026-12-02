import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { Types } from 'mongoose';
import { buildEqOrInFilter, MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  ActivateDatasetSynonymVersionWriteSchema,
  CreateDatasetSynonymWriteSchema,
  DatasetSynonymDomainReadSchema,
  DisableDatasetSynonymVersionWriteSchema,
  type ActivateDatasetSynonymVersionWriteInput,
  type CreateDatasetSynonymWriteInput,
  type DatasetSynonymDeleteScope,
  type DatasetSynonymDomainDTO,
  type DatasetSynonymRepository,
  type DisableDatasetSynonymVersionWriteInput
} from '../repo.type';
import { datasetSynonymMongoCollection, type DatasetSynonymMongoDoc } from './schema';

const DATASET_SYNONYM_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  fileName: 1,
  size: 1,
  uploadTime: 1,
  uploaderId: 1,
  version: 1,
  enabled: 1,
  emptyVersions: 1,
  schemaVersion: 1,
  updateTime: 1
} as const;

/** DatasetSynonym 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoDatasetSynonymRepository
  extends MongoRepositoryBase<DatasetSynonymMongoDoc, typeof DatasetSynonymDomainReadSchema>
  implements DatasetSynonymRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetSynonymMongoCollection,
      readSchema: DatasetSynonymDomainReadSchema,
      runtime
    });
  }

  private buildDatasetScopeFilter(
    datasetId?: string,
    datasetIds?: readonly string[]
  ): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    let singleOid: Types.ObjectId | undefined;
    if (datasetId !== undefined) {
      const parsed = this.tryOid(datasetId);
      if (parsed === null) {
        return null;
      }
      singleOid = parsed;
    }

    let validMulti: Types.ObjectId[] | undefined;
    if (datasetIds !== undefined) {
      validMulti = this.validUniqueOids(datasetIds);
      if (validMulti.length === 0) {
        return null;
      }
    }

    if (singleOid !== undefined && validMulti !== undefined) {
      const singleHex = singleOid.toHexString();
      return validMulti.some((item) => item.toHexString() === singleHex) ? singleOid : null;
    }
    if (singleOid !== undefined) {
      return singleOid;
    }
    if (validMulti !== undefined) {
      return buildEqOrInFilter(validMulti);
    }
    return undefined;
  }

  async findById({
    id,
    tx,
    useReadReplica = false
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const query = this.model.findOne({ _id: idOid }, DATASET_SYNONYM_PROJECTION, readOpts);
    if (readOpts.session === undefined && !useReadReplica) {
      query.read('primary');
    }

    const doc = await query.lean();
    return this.parseNullable(doc);
  }

  async findByTeamAndDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const query = this.model.findOne(
      {
        teamId: teamOid,
        datasetId: datasetOid
      },
      DATASET_SYNONYM_PROJECTION,
      readOpts
    );
    if (readOpts.session === undefined && !useReadReplica) {
      query.read('primary');
    }

    const doc = await query.lean();
    return this.parseNullable(doc);
  }

  async create({
    data,
    tx
  }: {
    data: CreateDatasetSynonymWriteInput;
    tx?: DbSession;
  }): Promise<DatasetSynonymDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateDatasetSynonymWriteSchema.parse(data);

    const [created] = await this.withUniqueConflict(() =>
      this.model.create(
        [
          {
            _id: this.oid(parsed._id ?? createEntityId()),
            teamId: this.oid(parsed.teamId),
            datasetId: this.oid(parsed.datasetId),
            ...(parsed.fileName !== undefined && { fileName: parsed.fileName }),
            ...(parsed.size !== undefined && { size: parsed.size }),
            ...(parsed.uploadTime !== undefined && { uploadTime: parsed.uploadTime }),
            ...(parsed.uploaderId !== undefined && { uploaderId: this.oid(parsed.uploaderId) }),
            version: parsed.version,
            enabled: parsed.enabled,
            emptyVersions: parsed.emptyVersions,
            schemaVersion: parsed.schemaVersion,
            updateTime: parsed.updateTime ?? new Date()
          }
        ],
        txOpts
      )
    );

    return this.parseRow(created.toObject());
  }

  async activateVersion({
    data,
    tx
  }: {
    data: ActivateDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = ActivateDatasetSynonymVersionWriteSchema.parse(data);

    const res = await this.model.updateOne(
      {
        _id: this.oid(parsed.id),
        teamId: this.oid(parsed.teamId),
        datasetId: this.oid(parsed.datasetId),
        version: parsed.expectedVersion
      },
      {
        $set: {
          ...(parsed.fileName !== undefined && { fileName: parsed.fileName }),
          ...(parsed.size !== undefined && { size: parsed.size }),
          ...(parsed.uploadTime !== undefined && { uploadTime: parsed.uploadTime }),
          ...(parsed.uploaderId !== undefined && { uploaderId: this.oid(parsed.uploaderId) }),
          version: parsed.version,
          enabled: true,
          ...(parsed.emptyVersions !== undefined && { emptyVersions: parsed.emptyVersions }),
          schemaVersion: parsed.schemaVersion,
          updateTime: parsed.updateTime ?? new Date()
        }
      },
      txOpts
    );

    return res.modifiedCount === 1;
  }

  async disableVersion({
    data,
    tx
  }: {
    data: DisableDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = DisableDatasetSynonymVersionWriteSchema.parse(data);

    const res = await this.model.updateOne(
      {
        _id: this.oid(parsed.id),
        teamId: this.oid(parsed.teamId),
        datasetId: this.oid(parsed.datasetId),
        version: parsed.expectedVersion
      },
      {
        $set: {
          version: parsed.version,
          enabled: false,
          ...(parsed.emptyVersions !== undefined && { emptyVersions: parsed.emptyVersions }),
          schemaVersion: parsed.schemaVersion,
          updateTime: parsed.updateTime ?? new Date()
        },
        $unset: {
          fileName: '',
          size: '',
          uploadTime: '',
          uploaderId: '',
          rebuildTotal: '',
          rebuildCompleted: ''
        }
      },
      txOpts
    );

    return res.modifiedCount === 1;
  }

  async pullEmptyVersions({
    id,
    teamId,
    datasetId,
    expectedVersion,
    versions,
    tx
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    expectedVersion: number;
    versions: readonly number[];
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (
      idOid === null ||
      teamOid === null ||
      datasetOid === null ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion <= 0
    ) {
      return false;
    }

    const uniqueVersions = Array.from(
      new Set(versions.filter((version) => Number.isInteger(version) && version >= 0))
    );
    if (uniqueVersions.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        teamId: teamOid,
        datasetId: datasetOid,
        version: expectedVersion
      },
      {
        $pull: {
          emptyVersions: { $in: uniqueVersions }
        }
      },
      txOpts
    );

    return res.modifiedCount > 0;
  }

  async deleteByDatasets({
    teamId,
    datasetId,
    datasetIds,
    tx
  }: DatasetSynonymDeleteScope & { tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const datasetFilter = this.buildDatasetScopeFilter(datasetId, datasetIds);
    if (datasetFilter === null || datasetFilter === undefined) {
      return 0;
    }

    return this.deleteManyCount(
      {
        teamId: teamOid,
        datasetId: datasetFilter
      },
      txOpts
    );
  }
}
