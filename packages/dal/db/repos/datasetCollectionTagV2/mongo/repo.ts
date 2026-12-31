import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { FilterQuery } from 'mongoose';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import { dedupeNonEmptyStrings } from '../../../parse';
import {
  DatasetCollectionTagV2AddOptionsSchema,
  DatasetCollectionTagV2CreateManySchema,
  DatasetCollectionTagV2CreateSchema,
  DatasetCollectionTagV2FilterReadSchema,
  DatasetCollectionTagV2NameReadSchema,
  DatasetCollectionTagV2ReadSchema,
  DatasetCollectionTagV2TypeReadSchema,
  DatasetCollectionTagV2UpdateSchema,
  type AddDatasetCollectionTagV2OptionsInput,
  type CreateDatasetCollectionTagV2Input,
  type CreateManyDatasetCollectionTagsV2Input,
  type DatasetCollectionTagV2FilterRecord,
  type DatasetCollectionTagV2NameRecord,
  type DatasetCollectionTagV2Record,
  type DatasetCollectionTagV2TypeRecord,
  type DatasetCollectionTagV2Repository,
  type DeleteDatasetCollectionTagV2ByIdInput,
  type DeleteDatasetCollectionTagsV2ByDatasetsInput,
  type DeleteDatasetCollectionTagsV2ByIdsInput,
  type FindDatasetCollectionTagV2ByIdInput,
  type FindDatasetCollectionTagV2ByNameInput,
  type FindDatasetCollectionTagV2MigrationCarrierInput,
  type FindDatasetCollectionTagV2NamesByDatasetAndIdsInput,
  type FindDatasetCollectionTagsV2ByIdsInput,
  type FindDatasetCollectionTagsV2ByNamesInput,
  type FindDatasetCollectionTagsV2ForFilterInput,
  type ListDatasetCollectionTagsV2ByDatasetInput,
  type ListDatasetCollectionTagsV2ForCatalogInput,
  type ListDatasetCollectionTagsV2ForCatalogResult,
  type UpdateDatasetCollectionTagV2Input
} from '../repo.type';
import {
  datasetCollectionTagV2MongoCollection,
  type DatasetCollectionTagV2MongoDoc
} from './schema';

const DATASET_COLLECTION_TAG_V2_PROJECTION = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  tag: 1,
  tagType: 1,
  options: 1,
  fromMigration: 1
} as const;

const DATASET_COLLECTION_TAG_V2_NAME_PROJECTION = {
  _id: 1,
  tag: 1
} as const;

const DATASET_COLLECTION_TAG_V2_TYPE_PROJECTION = {
  _id: 1,
  tagType: 1
} as const;

const DATASET_COLLECTION_TAG_V2_FILTER_PROJECTION = {
  _id: 1,
  datasetId: 1,
  tag: 1,
  tagType: 1,
  fromMigration: 1
} as const;

export class MongoDatasetCollectionTagV2Repository
  extends MongoRepositoryBase<
    DatasetCollectionTagV2MongoDoc,
    typeof DatasetCollectionTagV2ReadSchema
  >
  implements DatasetCollectionTagV2Repository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetCollectionTagV2MongoCollection,
      readSchema: DatasetCollectionTagV2ReadSchema,
      runtime
    });
  }

  async findById({
    id,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByIdInput): Promise<DatasetCollectionTagV2Record | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const tagOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!tagOid || !teamOid || !datasetOid) return null;

    const row = await this.model
      .findOne(
        { _id: tagOid, teamId: teamOid, datasetId: datasetOid },
        DATASET_COLLECTION_TAG_V2_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row);
  }

  async findByName({
    teamId,
    datasetId,
    tag,
    excludeId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByNameInput): Promise<DatasetCollectionTagV2Record | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!teamOid || !datasetOid || !tag) return null;

    const excludeOid = excludeId !== undefined ? this.tryOid(excludeId) : null;
    const row = await this.model
      .findOne(
        {
          teamId: teamOid,
          datasetId: datasetOid,
          tag,
          ...(excludeOid ? { _id: { $ne: excludeOid } } : {})
        },
        DATASET_COLLECTION_TAG_V2_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row);
  }

  async findMigrationCarrier({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2MigrationCarrierInput): Promise<DatasetCollectionTagV2Record | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!teamOid || !datasetOid) return null;

    const row = await this.model
      .findOne(
        { teamId: teamOid, datasetId: datasetOid, fromMigration: true },
        DATASET_COLLECTION_TAG_V2_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(row);
  }

  async listByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: ListDatasetCollectionTagsV2ByDatasetInput): Promise<DatasetCollectionTagV2Record[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!teamOid || !datasetOid) return [];

    const rows = await this.model
      .find(
        { teamId: teamOid, datasetId: datasetOid },
        DATASET_COLLECTION_TAG_V2_PROJECTION,
        readOpts
      )
      .sort({ _id: 1 })
      .lean();
    return this.parseList(rows);
  }

  /**
   * 按行数与选项规模限制读取标签目录：读取量在仓储端即被截断，
   * 超限信号在解析之前按原始行数判定：脏行同样占用读取额度并计入原始行数，解析后不进入 `rows`。
   */
  async listForCatalog({
    teamId,
    datasetId,
    limit,
    maxOptions,
    tx,
    useReadReplica
  }: ListDatasetCollectionTagsV2ForCatalogInput): Promise<ListDatasetCollectionTagsV2ForCatalogResult> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!teamOid || !datasetOid) return { rows: [], exceeded: false };

    const query = this.model
      .find(
        { teamId: teamOid, datasetId: datasetOid },
        {
          ...DATASET_COLLECTION_TAG_V2_PROJECTION,
          // 选项规模在读投影层截断：大目录不必把全部选项读回内存。
          options: { $slice: maxOptions }
        },
        readOpts
      )
      // 按作用域内唯一的 tag 排序：命中 teamId_1_datasetId_1_tag_1 复合索引，
      // limit 可在索引层早停，不必扫描目标库全部文档后再排序。
      .sort({ tag: 1 })
      // 多读一条：原始行数超过 limit 即说明目录超预算，调用方据此降级为无过滤。
      .limit(limit + 1);
    const rawRows = await query.lean();
    // 超限判定在解析之前完成：被 parse 跳过的脏行同样占用读取额度，必须计入原始行数。
    const exceeded = rawRows.length > limit;
    return { rows: this.parseList(rawRows.slice(0, limit)), exceeded };
  }

  async findByNames({
    teamId,
    datasetId,
    tags,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByNamesInput): Promise<DatasetCollectionTagV2Record[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (!teamOid || !datasetOid || uniqueTags.length === 0) return [];

    return this.findManyByInChunks({
      values: uniqueTags,
      buildFilter: (tagFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        tag: tagFilter
      }),
      projection: DATASET_COLLECTION_TAG_V2_PROJECTION,
      readOpts
    });
  }

  private resolveByIdsScope({
    teamId,
    datasetId,
    ids
  }: Pick<FindDatasetCollectionTagsV2ByIdsInput, 'teamId' | 'datasetId' | 'ids'>) {
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const validIds = this.validUniqueOids(ids);
    if (!teamOid || !datasetOid || validIds.length === 0) return null;
    return { teamOid, datasetOid, validIds };
  }

  async findByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2Record[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (!scope) return [];

    return this.findManyByInChunks({
      values: scope.validIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: scope.teamOid,
        datasetId: scope.datasetOid,
        ...(tagType ? { tagType } : {})
      }),
      projection: DATASET_COLLECTION_TAG_V2_PROJECTION,
      readOpts
    });
  }

  async findTypesByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2TypeRecord[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (!scope) return [];

    return this.findManyByInChunks({
      values: scope.validIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: scope.teamOid,
        datasetId: scope.datasetOid,
        ...(tagType ? { tagType } : {})
      }),
      projection: DATASET_COLLECTION_TAG_V2_TYPE_PROJECTION,
      readSchema: DatasetCollectionTagV2TypeReadSchema,
      readOpts
    });
  }

  async findNamesByDatasetAndIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2NamesByDatasetAndIdsInput): Promise<
    DatasetCollectionTagV2NameRecord[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const datasetOid = this.tryOid(datasetId);
    const validIds = this.validUniqueOids(ids);
    if ((teamId !== undefined && !teamOid) || !datasetOid || validIds.length === 0) return [];

    return this.findManyByInChunks({
      values: validIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid ? { teamId: teamOid } : {}),
        datasetId: datasetOid
      }),
      projection: DATASET_COLLECTION_TAG_V2_NAME_PROJECTION,
      readSchema: DatasetCollectionTagV2NameReadSchema,
      readOpts
    });
  }

  async findForCollectionFilter({
    teamId,
    datasetIds,
    tags,
    includeMigrationCarrier = false,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ForFilterInput): Promise<DatasetCollectionTagV2FilterRecord[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const validDatasetOids = this.validUniqueOids(datasetIds);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (
      !teamOid ||
      validDatasetOids.length === 0 ||
      (uniqueTags.length === 0 && !includeMigrationCarrier)
    ) {
      return [];
    }

    const baseFilter: FilterQuery<DatasetCollectionTagV2MongoDoc> = {
      teamId: teamOid,
      datasetId: buildEqOrInFilter(validDatasetOids)
    };
    const filter: FilterQuery<DatasetCollectionTagV2MongoDoc> =
      uniqueTags.length > 0 && includeMigrationCarrier
        ? {
            ...baseFilter,
            $or: [{ tag: buildEqOrInFilter(uniqueTags) }, { fromMigration: true }]
          }
        : uniqueTags.length > 0
          ? {
              ...baseFilter,
              tag: buildEqOrInFilter(uniqueTags)
            }
          : {
              ...baseFilter,
              fromMigration: true
            };

    const rows = await this.model
      .find(filter, DATASET_COLLECTION_TAG_V2_FILTER_PROJECTION, readOpts)
      .lean();
    return this.parseList(rows, DatasetCollectionTagV2FilterReadSchema);
  }

  async create(input: CreateDatasetCollectionTagV2Input): Promise<DatasetCollectionTagV2Record> {
    const txOpts = this.txOpts(input.tx);
    const parsed = DatasetCollectionTagV2CreateSchema.parse(input);

    return this.createOne({
      doc: {
        teamId: this.oid(parsed.teamId),
        datasetId: this.oid(parsed.datasetId),
        tag: parsed.tag,
        tagType: parsed.tagType ?? DatasetCollectionTagTypeEnum.string,
        ...(parsed.options !== undefined ? { options: parsed.options } : {}),
        fromMigration: parsed.fromMigration ?? false
      },
      txOpts
    });
  }

  async createMany(input: CreateManyDatasetCollectionTagsV2Input): Promise<number> {
    const txOpts = this.txOpts(input.tx);
    const parsed = DatasetCollectionTagV2CreateManySchema.parse({ items: input.items });
    if (parsed.items.length === 0) return 0;

    const docs = parsed.items.map((item) => ({
      teamId: this.oid(item.teamId),
      datasetId: this.oid(item.datasetId),
      tag: item.tag,
      tagType: item.tagType ?? DatasetCollectionTagTypeEnum.string,
      options: item.options ?? [],
      fromMigration: item.fromMigration ?? false
    }));

    return this.insertChunkedCount({
      docs,
      txOpts
    });
  }

  async updateById(input: UpdateDatasetCollectionTagV2Input): Promise<boolean> {
    const txOpts = this.txOpts(input.tx);
    const parsed = DatasetCollectionTagV2UpdateSchema.parse(input);

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(
        {
          _id: this.oid(parsed.id),
          teamId: this.oid(parsed.teamId),
          datasetId: this.oid(parsed.datasetId)
        },
        {
          $set: {
            tag: parsed.tag,
            ...(parsed.options !== undefined ? { options: parsed.options } : {})
          }
        },
        txOpts
      )
    );
    return res.matchedCount > 0;
  }

  async addOptions(input: AddDatasetCollectionTagV2OptionsInput): Promise<boolean> {
    const txOpts = this.txOpts(input.tx);
    const parsed = DatasetCollectionTagV2AddOptionsSchema.parse(input);
    const cleanOptions = dedupeNonEmptyStrings(parsed.options.map((value) => value.trim()));
    if (cleanOptions.length === 0) return false;

    const scopeFilter = {
      _id: this.oid(parsed.id),
      teamId: this.oid(parsed.teamId),
      datasetId: this.oid(parsed.datasetId)
    };

    // 对历史可能存有 `options: null` 的脏文档先按数组/缺失分支做原子 `$addToSet`，避免直接抛出非数组类型异常并导致事务中止
    const res = await this.model.updateOne(
      {
        ...scopeFilter,
        $or: [{ options: { $exists: false } }, { options: { $type: 'array' } }]
      },
      { $addToSet: { options: { $each: cleanOptions } } },
      txOpts
    );
    if (res.matchedCount > 0) return true;

    // 非数组历史脏数据：若原值为非空字符串先归一化为单元素数组并去重保留，否则安全重置后写入 cleanOptions
    const repaired = await this.model.updateOne(
      {
        ...scopeFilter,
        options: { $exists: true, $not: { $type: 'array' } }
      },
      [
        {
          $set: {
            options: {
              $let: {
                vars: {
                  preserved: {
                    $cond: [
                      { $eq: [{ $type: '$options' }, 'string'] },
                      {
                        $let: {
                          vars: { trimmed: { $trim: { input: '$options' } } },
                          in: {
                            $cond: [{ $ne: ['$$trimmed', ''] }, ['$$trimmed'], []]
                          }
                        }
                      },
                      []
                    ]
                  }
                },
                in: {
                  $concatArrays: [
                    '$$preserved',
                    {
                      $filter: {
                        input: { $literal: cleanOptions },
                        as: 'opt',
                        cond: { $not: [{ $in: ['$$opt', '$$preserved'] }] }
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ],
      txOpts
    );
    return repaired.matchedCount > 0;
  }

  async deleteById({
    id,
    teamId,
    datasetId,
    tx
  }: DeleteDatasetCollectionTagV2ByIdInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const tagOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (!tagOid || !teamOid || !datasetOid) return false;

    return (
      (await this.deleteOneCount({ _id: tagOid, teamId: teamOid, datasetId: datasetOid }, txOpts)) >
      0
    );
  }

  async deleteByIds({
    teamId,
    datasetId,
    ids,
    tx
  }: DeleteDatasetCollectionTagsV2ByIdsInput): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    const validIds = this.validUniqueOids(ids);
    if (!teamOid || !datasetOid || validIds.length === 0) return 0;

    return this.deleteManyByInChunks({
      values: validIds,
      buildFilter: (chunkFilter) => ({
        teamId: teamOid,
        datasetId: datasetOid,
        _id: chunkFilter
      }),
      txOpts
    });
  }

  async deleteByDatasets({
    teamId,
    datasetIds,
    tx
  }: DeleteDatasetCollectionTagsV2ByDatasetsInput): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const validDatasetIds = this.validUniqueOids(datasetIds);
    if (!teamOid || validDatasetIds.length === 0) return 0;

    return this.deleteManyByInChunks({
      values: validDatasetIds,
      buildFilter: (chunkFilter) => ({
        teamId: teamOid,
        datasetId: chunkFilter
      }),
      txOpts
    });
  }
}
