import { createHash } from 'node:crypto';
import type { Kysely, Selectable } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseTinyIntBoolean
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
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
  type DatasetCollectionTagV2Repository,
  type DatasetCollectionTagV2TypeRecord,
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
  type UpdateDatasetCollectionTagV2Input
} from '../repo.type';
import {
  DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
  DatasetCollectionTagV2OptionTableName,
  DatasetCollectionTagV2TableName,
  type DatasetCollectionTagV2Database,
  type DatasetCollectionTagV2OceanBaseRow
} from './table';

/** `OR` 与双 `IN` 组合查询单边列表上限，确保累计参数量低于 500 占位符预算。 */
const MAX_COMBINED_FILTER_LIST_SIZE = 240;

const TAG_V2_PARENT_SELECT_COLUMNS = [
  `${DatasetCollectionTagV2TableName}._id`,
  `${DatasetCollectionTagV2TableName}.team_id`,
  `${DatasetCollectionTagV2TableName}.dataset_id`,
  `${DatasetCollectionTagV2TableName}.tag`,
  `${DatasetCollectionTagV2TableName}.tag_type`,
  `${DatasetCollectionTagV2TableName}.from_migration`
] as const;

const TAG_V2_DERIVED_SELECT_COLUMNS = [
  'p._id',
  'p.team_id',
  'p.dataset_id',
  'p.tag',
  'p.tag_type',
  'p.from_migration'
] as const;

type TagV2ParentSelectedRow = Omit<Selectable<DatasetCollectionTagV2OceanBaseRow>, 'tag_hash'>;

type TagV2JoinedRow = TagV2ParentSelectedRow & {
  option_value: string | null;
};

const hashUtf8Sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const buildOptionInsertRows = ({
  teamId,
  datasetId,
  tagId,
  options,
  startPosition = 0
}: {
  teamId: string;
  datasetId: string;
  tagId: string;
  options: readonly string[];
  startPosition?: number;
}) =>
  options.map((value, index) => ({
    _id: createEntityId(),
    team_id: teamId,
    dataset_id: datasetId,
    tag_id: tagId,
    position: startPosition + index,
    value
  }));

/** `dataset_collection_tags_v2` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseDatasetCollectionTagV2Repository
  extends OceanBaseRepositoryBase<
    DatasetCollectionTagV2Database,
    typeof DatasetCollectionTagV2TableName,
    typeof DatasetCollectionTagV2ReadSchema
  >
  implements DatasetCollectionTagV2Repository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetCollectionTagV2TableName,
      readSchema: DatasetCollectionTagV2ReadSchema,
      runtime
    });
  }

  private mapRow(row: TagV2ParentSelectedRow, options: readonly string[]) {
    return {
      _id: row._id,
      teamId: row.team_id,
      datasetId: row.dataset_id,
      tag: row.tag,
      tagType: row.tag_type,
      options: [...options],
      fromMigration: parseOceanBaseTinyIntBoolean(row.from_migration)
    };
  }

  /** 将单条 `LEFT JOIN` 快照行按父行 `_id` 聚合并保持 SQL 排序（支持保留重复选项与原序）。 */
  private collectJoinedRows(
    joinedRows: readonly TagV2JoinedRow[]
  ): Array<ReturnType<OceanBaseDatasetCollectionTagV2Repository['mapRow']>> {
    const grouped: Array<{ parent: TagV2ParentSelectedRow; options: string[] }> = [];
    const byId = new Map<string, { parent: TagV2ParentSelectedRow; options: string[] }>();

    for (const row of joinedRows) {
      let entry = byId.get(row._id);
      if (entry === undefined) {
        entry = { parent: row, options: [] };
        byId.set(row._id, entry);
        grouped.push(entry);
      }
      if (row.option_value !== null) {
        entry.options.push(row.option_value);
      }
    }

    return grouped.map(({ parent, options }) => this.mapRow(parent, options));
  }

  private resolveByIdsScope({
    teamId,
    datasetId,
    ids
  }: Pick<FindDatasetCollectionTagsV2ByIdsInput, 'teamId' | 'datasetId' | 'ids'>) {
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return null;
    }
    return {
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      validIds
    };
  }

  async findById({
    id,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByIdInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const joinedRows = await executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
        join
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.team_id`,
            '=',
            `${DatasetCollectionTagV2TableName}.team_id`
          )
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.dataset_id`,
            '=',
            `${DatasetCollectionTagV2TableName}.dataset_id`
          )
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.tag_id`,
            '=',
            `${DatasetCollectionTagV2TableName}._id`
          )
      )
      .select([
        ...TAG_V2_PARENT_SELECT_COLUMNS,
        `${DatasetCollectionTagV2OptionTableName}.value as option_value`
      ])
      .where(`${DatasetCollectionTagV2TableName}._id`, '=', normalizedId)
      .where(`${DatasetCollectionTagV2TableName}.team_id`, '=', normalizedTeamId)
      .where(`${DatasetCollectionTagV2TableName}.dataset_id`, '=', normalizedDatasetId)
      .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
      .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
      .execute();

    return this.parseNullable(this.collectJoinedRows(joinedRows)[0]);
  }

  async findByName({
    teamId,
    datasetId,
    tag,
    excludeId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByNameInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || !tag) {
      return null;
    }

    const normalizedExcludeId = excludeId !== undefined ? this.tryNormalizeId(excludeId) : null;
    const joinedRows = await executor
      .selectFrom((eb) => {
        let parentQuery = eb
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(TAG_V2_PARENT_SELECT_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('tag_hash', '=', hashUtf8Sha256(tag))
          // 叠加原值精确匹配，防止极端哈希碰撞误命中其他标签名。
          .where('tag', '=', tag);

        if (normalizedExcludeId !== null) {
          parentQuery = parentQuery.where('_id', '!=', normalizedExcludeId);
        }

        return parentQuery.limit(1).as('p');
      })
      .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
        join
          .onRef(`${DatasetCollectionTagV2OptionTableName}.team_id`, '=', 'p.team_id')
          .onRef(`${DatasetCollectionTagV2OptionTableName}.dataset_id`, '=', 'p.dataset_id')
          .onRef(`${DatasetCollectionTagV2OptionTableName}.tag_id`, '=', 'p._id')
      )
      .select([
        ...TAG_V2_DERIVED_SELECT_COLUMNS,
        `${DatasetCollectionTagV2OptionTableName}.value as option_value`
      ])
      .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
      .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
      .execute();

    return this.parseNullable(this.collectJoinedRows(joinedRows)[0]);
  }

  async findMigrationCarrier({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2MigrationCarrierInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const joinedRows = await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(TAG_V2_PARENT_SELECT_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('from_migration', '=', 1)
          .limit(1)
          .as('p')
      )
      .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
        join
          .onRef(`${DatasetCollectionTagV2OptionTableName}.team_id`, '=', 'p.team_id')
          .onRef(`${DatasetCollectionTagV2OptionTableName}.dataset_id`, '=', 'p.dataset_id')
          .onRef(`${DatasetCollectionTagV2OptionTableName}.tag_id`, '=', 'p._id')
      )
      .select([
        ...TAG_V2_DERIVED_SELECT_COLUMNS,
        `${DatasetCollectionTagV2OptionTableName}.value as option_value`
      ])
      .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
      .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
      .execute();

    return this.parseNullable(this.collectJoinedRows(joinedRows)[0]);
  }

  async listByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: ListDatasetCollectionTagsV2ByDatasetInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const joinedRows = await executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
        join
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.team_id`,
            '=',
            `${DatasetCollectionTagV2TableName}.team_id`
          )
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.dataset_id`,
            '=',
            `${DatasetCollectionTagV2TableName}.dataset_id`
          )
          .onRef(
            `${DatasetCollectionTagV2OptionTableName}.tag_id`,
            '=',
            `${DatasetCollectionTagV2TableName}._id`
          )
      )
      .select([
        ...TAG_V2_PARENT_SELECT_COLUMNS,
        `${DatasetCollectionTagV2OptionTableName}.value as option_value`
      ])
      .where(`${DatasetCollectionTagV2TableName}.team_id`, '=', normalizedTeamId)
      .where(`${DatasetCollectionTagV2TableName}.dataset_id`, '=', normalizedDatasetId)
      .orderBy(`${DatasetCollectionTagV2TableName}._id`, 'asc')
      .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
      .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
      .execute();

    return this.parseList(this.collectJoinedRows(joinedRows));
  }

  async findByNames({
    teamId,
    datasetId,
    tags,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByNamesInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (normalizedTeamId === null || normalizedDatasetId === null || uniqueTags.length === 0) {
      return [];
    }

    const uniqueTagSet = new Set(uniqueTags);
    const tagHashes = Array.from(new Set(uniqueTags.map(hashUtf8Sha256)));
    const mappedRows: Array<ReturnType<OceanBaseDatasetCollectionTagV2Repository['mapRow']>> = [];
    for (const hashChunk of this.chunkBatch(tagHashes)) {
      const joinedRows = await executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
          join
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.team_id`,
              '=',
              `${DatasetCollectionTagV2TableName}.team_id`
            )
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.dataset_id`,
              '=',
              `${DatasetCollectionTagV2TableName}.dataset_id`
            )
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.tag_id`,
              '=',
              `${DatasetCollectionTagV2TableName}._id`
            )
        )
        .select([
          ...TAG_V2_PARENT_SELECT_COLUMNS,
          `${DatasetCollectionTagV2OptionTableName}.value as option_value`
        ])
        .where(`${DatasetCollectionTagV2TableName}.team_id`, '=', normalizedTeamId)
        .where(`${DatasetCollectionTagV2TableName}.dataset_id`, '=', normalizedDatasetId)
        .where(`${DatasetCollectionTagV2TableName}.tag_hash`, 'in', hashChunk)
        .orderBy(`${DatasetCollectionTagV2TableName}._id`, 'asc')
        .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
        .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
        .execute();
      // 回表过滤原值，避免哈希碰撞误返回同哈希不同名标签。
      const exactRows = joinedRows.filter((row) => uniqueTagSet.has(row.tag));
      mappedRows.push(...this.collectJoinedRows(exactRows));
    }

    return this.parseList(mappedRows);
  }

  async findByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (scope === null) {
      return [];
    }

    const mappedRows: Array<ReturnType<OceanBaseDatasetCollectionTagV2Repository['mapRow']>> = [];
    for (const idChunk of this.chunkBatch(scope.validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .leftJoin(DatasetCollectionTagV2OptionTableName, (join) =>
          join
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.team_id`,
              '=',
              `${DatasetCollectionTagV2TableName}.team_id`
            )
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.dataset_id`,
              '=',
              `${DatasetCollectionTagV2TableName}.dataset_id`
            )
            .onRef(
              `${DatasetCollectionTagV2OptionTableName}.tag_id`,
              '=',
              `${DatasetCollectionTagV2TableName}._id`
            )
        )
        .select([
          ...TAG_V2_PARENT_SELECT_COLUMNS,
          `${DatasetCollectionTagV2OptionTableName}.value as option_value`
        ])
        .where(`${DatasetCollectionTagV2TableName}._id`, 'in', idChunk)
        .where(`${DatasetCollectionTagV2TableName}.team_id`, '=', scope.teamId)
        .where(`${DatasetCollectionTagV2TableName}.dataset_id`, '=', scope.datasetId);

      if (tagType) {
        query = query.where(`${DatasetCollectionTagV2TableName}.tag_type`, '=', tagType);
      }

      const joinedRows = await query
        .orderBy(`${DatasetCollectionTagV2TableName}._id`, 'asc')
        .orderBy(`${DatasetCollectionTagV2OptionTableName}.position`, 'asc')
        .orderBy(`${DatasetCollectionTagV2OptionTableName}._id`, 'asc')
        .execute();
      mappedRows.push(...this.collectJoinedRows(joinedRows));
    }

    return this.parseList(mappedRows);
  }

  async findTypesByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2TypeRecord[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (scope === null) {
      return [];
    }

    const mappedRows: Array<{ _id: string; tagType: string | null }> = [];
    for (const idChunk of this.chunkBatch(scope.validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .select(['_id', 'tag_type'])
        .where('_id', 'in', idChunk)
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId);

      if (tagType) {
        query = query.where('tag_type', '=', tagType);
      }

      const chunkRows = await query.execute();
      for (const row of chunkRows) {
        mappedRows.push({
          _id: row._id,
          tagType: row.tag_type
        });
      }
    }

    return this.parseList(mappedRows, DatasetCollectionTagV2TypeReadSchema);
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (
      (teamId !== undefined && normalizedTeamId === null) ||
      normalizedDatasetId === null ||
      validIds.length === 0
    ) {
      return [];
    }

    const mappedRows: Array<{ _id: string; tag: string }> = [];
    for (const idChunk of this.chunkBatch(validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .select(['_id', 'tag'])
        .where('_id', 'in', idChunk)
        .where('dataset_id', '=', normalizedDatasetId);

      if (normalizedTeamId !== undefined && normalizedTeamId !== null) {
        query = query.where('team_id', '=', normalizedTeamId);
      }

      const chunkRows = await query.execute();
      for (const row of chunkRows) {
        mappedRows.push({
          _id: row._id,
          tag: row.tag
        });
      }
    }

    return this.parseList(mappedRows, DatasetCollectionTagV2NameReadSchema);
  }

  async findForCollectionFilter({
    teamId,
    datasetIds,
    tags,
    includeMigrationCarrier = false,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ForFilterInput): Promise<DatasetCollectionTagV2FilterRecord[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (
      normalizedTeamId === null ||
      validDatasetIds.length === 0 ||
      (uniqueTags.length === 0 && !includeMigrationCarrier)
    ) {
      return [];
    }

    const uniqueTagSet = new Set(uniqueTags);
    const tagHashes = Array.from(new Set(uniqueTags.map(hashUtf8Sha256)));
    const tagHashChunks = tagHashes.length > 0 ? this.chunkBatch(tagHashes) : [];
    const canCombineWithOr =
      includeMigrationCarrier &&
      tagHashChunks.length === 1 &&
      tagHashes.length <= MAX_COMBINED_FILTER_LIST_SIZE;
    const datasetChunkSize = canCombineWithOr
      ? MAX_COMBINED_FILTER_LIST_SIZE
      : DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    const collectedRows: Array<
      Pick<
        DatasetCollectionTagV2OceanBaseRow,
        '_id' | 'dataset_id' | 'tag' | 'tag_type' | 'from_migration'
      >
    > = [];
    const seenIds = new Set<string>();

    const collect = (
      rows: ReadonlyArray<
        Pick<
          DatasetCollectionTagV2OceanBaseRow,
          '_id' | 'dataset_id' | 'tag' | 'tag_type' | 'from_migration'
        >
      >
    ) => {
      for (const row of rows) {
        const matchesCarrier = includeMigrationCarrier && row.from_migration === 1;
        const matchesExactTag = uniqueTagSet.has(row.tag);
        if ((matchesCarrier || matchesExactTag) && !seenIds.has(row._id)) {
          seenIds.add(row._id);
          collectedRows.push(row);
        }
      }
    };

    for (const datasetChunk of this.chunkBatch(validDatasetIds, datasetChunkSize)) {
      if (tagHashChunks.length === 0) {
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('from_migration', '=', 1)
          .execute();
        collect(rows);
        continue;
      }

      if (canCombineWithOr) {
        const onlyHashChunk = tagHashChunks[0]!;
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where((eb) => eb.or([eb('tag_hash', 'in', onlyHashChunk), eb('from_migration', '=', 1)]))
          .execute();
        collect(rows);
        continue;
      }

      for (const hashChunk of tagHashChunks) {
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('tag_hash', 'in', hashChunk)
          .execute();
        collect(rows);
      }

      if (includeMigrationCarrier) {
        const carrierRows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('from_migration', '=', 1)
          .execute();
        collect(carrierRows);
      }
    }

    return this.parseList(
      collectedRows.map((row) => ({
        _id: row._id,
        datasetId: row.dataset_id,
        tag: row.tag,
        tagType: row.tag_type,
        fromMigration: parseOceanBaseTinyIntBoolean(row.from_migration)
      })),
      DatasetCollectionTagV2FilterReadSchema
    );
  }

  async create(input: CreateDatasetCollectionTagV2Input): Promise<DatasetCollectionTagV2Record> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2CreateSchema.parse(input);
    const id = createEntityId();
    const tagType = parsed.tagType ?? DatasetCollectionTagTypeEnum.string;
    const options = parsed.options ?? [];
    const fromMigration = parsed.fromMigration ?? false;

    const insertParentAndOptions = async (
      exec: Kysely<DatasetCollectionTagV2Database>,
      activeTx = input.tx
    ) => {
      await this.withUniqueConflict(
        () =>
          exec
            .insertInto(DatasetCollectionTagV2TableName)
            .values({
              _id: id,
              team_id: parsed.teamId,
              dataset_id: parsed.datasetId,
              tag: parsed.tag,
              tag_type: tagType,
              from_migration: fromMigration ? 1 : 0
            })
            .execute(),
        {
          table: DatasetCollectionTagV2TableName,
          constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY
        }
      );

      if (options.length > 0) {
        await this.insertChunked({
          table: DatasetCollectionTagV2OptionTableName,
          rows: buildOptionInsertRows({
            teamId: parsed.teamId,
            datasetId: parsed.datasetId,
            tagId: id,
            options
          }),
          tx: activeTx
        });
      }
    };

    if (options.length > 0) {
      await this.runWithTx({
        tx: input.tx,
        executor,
        fn: (exec, activeTx) => insertParentAndOptions(exec, activeTx)
      });
    } else {
      await insertParentAndOptions(executor, input.tx);
    }

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      datasetId: parsed.datasetId,
      tag: parsed.tag,
      tagType,
      options,
      fromMigration
    });
  }

  async createMany(input: CreateManyDatasetCollectionTagsV2Input): Promise<number> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2CreateManySchema.parse({ items: input.items });
    if (parsed.items.length === 0) {
      return 0;
    }

    const parentRows: Array<{
      _id: string;
      team_id: string;
      dataset_id: string;
      tag: string;
      tag_type: DatasetCollectionTagTypeEnum;
      from_migration: number;
    }> = [];
    const optionRows: Array<{
      _id: string;
      team_id: string;
      dataset_id: string;
      tag_id: string;
      position: number;
      value: string;
    }> = [];

    for (const item of parsed.items) {
      const id = createEntityId();
      parentRows.push({
        _id: id,
        team_id: item.teamId,
        dataset_id: item.datasetId,
        tag: item.tag,
        tag_type: item.tagType ?? DatasetCollectionTagTypeEnum.string,
        from_migration: item.fromMigration ? 1 : 0
      });
      const options = item.options ?? [];
      for (const optionRow of buildOptionInsertRows({
        teamId: item.teamId,
        datasetId: item.datasetId,
        tagId: id,
        options
      })) {
        optionRows.push(optionRow);
      }
    }

    if (optionRows.length === 0) {
      return this.insertChunked({
        table: DatasetCollectionTagV2TableName,
        rows: parentRows,
        constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
        tx: input.tx
      });
    }

    return this.runWithTx({
      tx: input.tx,
      executor,
      fn: async (_exec, activeTx) => {
        const insertedCount = await this.insertChunked({
          table: DatasetCollectionTagV2TableName,
          rows: parentRows,
          constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
          tx: activeTx
        });
        await this.insertChunked({
          table: DatasetCollectionTagV2OptionTableName,
          rows: optionRows,
          tx: activeTx
        });
        return insertedCount;
      }
    });
  }

  async updateById(input: UpdateDatasetCollectionTagV2Input): Promise<boolean> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2UpdateSchema.parse(input);

    if (parsed.options === undefined) {
      const res = await this.withUniqueConflict(
        () =>
          executor
            .updateTable(DatasetCollectionTagV2TableName)
            .set({ tag: parsed.tag })
            .where('_id', '=', parsed.id)
            .where('team_id', '=', parsed.teamId)
            .where('dataset_id', '=', parsed.datasetId)
            .executeTakeFirst(),
        {
          table: DatasetCollectionTagV2TableName,
          constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY
        }
      );
      // 匹配行（含值未变化时 numUpdatedRows=1, numChangedRows=0）均视为命中，与 Mongo matchedCount > 0 一致
      return Number(res.numUpdatedRows ?? 0n) > 0;
    }

    const nextOptions = parsed.options;
    return this.runWithTx({
      tx: input.tx,
      executor,
      fn: async (exec, activeTx) => {
        const res = await this.withUniqueConflict(
          () =>
            exec
              .updateTable(DatasetCollectionTagV2TableName)
              .set({ tag: parsed.tag })
              .where('_id', '=', parsed.id)
              .where('team_id', '=', parsed.teamId)
              .where('dataset_id', '=', parsed.datasetId)
              .executeTakeFirst(),
          {
            table: DatasetCollectionTagV2TableName,
            constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY
          }
        );
        if (Number(res.numUpdatedRows ?? 0n) === 0) {
          return false;
        }

        // 先删除旧选项再按新顺序回填，在同一事务内保持整组替换原子性。
        await exec
          .deleteFrom(DatasetCollectionTagV2OptionTableName)
          .where('team_id', '=', parsed.teamId)
          .where('dataset_id', '=', parsed.datasetId)
          .where('tag_id', '=', parsed.id)
          .execute();
        if (nextOptions.length > 0) {
          await this.insertChunked({
            table: DatasetCollectionTagV2OptionTableName,
            rows: buildOptionInsertRows({
              teamId: parsed.teamId,
              datasetId: parsed.datasetId,
              tagId: parsed.id,
              options: nextOptions
            }),
            tx: activeTx
          });
        }
        return true;
      }
    });
  }

  async addOptions(input: AddDatasetCollectionTagV2OptionsInput): Promise<boolean> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2AddOptionsSchema.parse(input);
    const cleanOptions = dedupeNonEmptyStrings(parsed.options.map((value) => value.trim()));
    if (cleanOptions.length === 0) {
      return false;
    }

    return this.runWithTx({
      tx: input.tx,
      executor,
      fn: async (exec, activeTx) => {
        // 使用父行悲观锁（skipLocked: false）序列化同标签并发追加，避免丢更新与 position 竞争
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(DatasetCollectionTagV2TableName)
              .select(['_id'])
              .where('_id', '=', parsed.id)
              .where('team_id', '=', parsed.teamId)
              .where('dataset_id', '=', parsed.datasetId)
        });
        if (lockedRows.length === 0) {
          return false;
        }

        const incomingByHash = new Map<string, string>();
        for (const option of cleanOptions) {
          incomingByHash.set(hashUtf8Sha256(option), option);
        }

        // 仅查询本次待追加项的哈希，避免随历史选项数量增长产生全量读回与整表重写
        const existingValues = new Set<string>();
        for (const hashChunk of this.chunkBatch(Array.from(incomingByHash.keys()))) {
          const existingRows = await exec
            .selectFrom(DatasetCollectionTagV2OptionTableName)
            .select(['value_hash', 'value'])
            .where('tag_id', '=', parsed.id)
            .where('value_hash', 'in', hashChunk)
            .execute();
          for (const row of existingRows) {
            const incoming = incomingByHash.get(row.value_hash);
            if (incoming !== undefined && row.value !== incoming) {
              throw new Error(
                'DatasetCollectionTagV2 option value SHA-256 hash collision detected'
              );
            }
            existingValues.add(row.value);
          }
        }

        const missingOptions = cleanOptions.filter((option) => !existingValues.has(option));
        if (missingOptions.length === 0) {
          return true;
        }

        const maxRow = await exec
          .selectFrom(DatasetCollectionTagV2OptionTableName)
          .select((eb) => eb.fn.max<number | string | null>('position').as('max_pos'))
          .where('tag_id', '=', parsed.id)
          .executeTakeFirst();
        const rawMaxPos = maxRow?.max_pos;
        const startPosition =
          rawMaxPos === null || rawMaxPos === undefined ? 0 : Number(rawMaxPos) + 1;

        await this.insertChunked({
          table: DatasetCollectionTagV2OptionTableName,
          rows: buildOptionInsertRows({
            teamId: parsed.teamId,
            datasetId: parsed.datasetId,
            tagId: parsed.id,
            options: missingOptions,
            startPosition
          }),
          tx: activeTx
        });

        return true;
      }
    });
  }

  async deleteById({
    id,
    teamId,
    datasetId,
    tx
  }: DeleteDatasetCollectionTagV2ByIdInput): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (exec) => {
        // 严格遵循「父表 → 子表」加锁/删除顺序，与 create/updateById/addOptions 一致，防止并发 addOptions 遗留孤儿选项或 AB-BA 死锁。
        const res = await exec
          .deleteFrom(DatasetCollectionTagV2TableName)
          .where('_id', '=', normalizedId)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .executeTakeFirst();
        if (Number(res.numDeletedRows ?? 0n) === 0) {
          return false;
        }
        await exec
          .deleteFrom(DatasetCollectionTagV2OptionTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('tag_id', '=', normalizedId)
          .execute();
        return true;
      }
    });
  }

  async deleteByIds({
    teamId,
    datasetId,
    ids,
    tx
  }: DeleteDatasetCollectionTagsV2ByIdsInput): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return 0;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (exec) => {
        let totalDeleted = 0;
        for (const idChunk of this.chunkBatch(validIds)) {
          // 严格遵循「父表 → 子表」加锁/删除顺序，防止并发 addOptions 遗留孤儿行或与 updateById 死锁。
          const res = await exec
            .deleteFrom(DatasetCollectionTagV2TableName)
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where('_id', 'in', idChunk)
            .executeTakeFirst();
          const deletedCount = Number(res.numDeletedRows ?? 0n);
          totalDeleted += deletedCount;
          if (deletedCount > 0) {
            await exec
              .deleteFrom(DatasetCollectionTagV2OptionTableName)
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', '=', normalizedDatasetId)
              .where('tag_id', 'in', idChunk)
              .execute();
          }
        }
        return totalDeleted;
      }
    });
  }

  async deleteByDatasets({
    teamId,
    datasetIds,
    tx
  }: DeleteDatasetCollectionTagsV2ByDatasetsInput): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0) {
      return 0;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (exec, activeTx) => {
        let totalDeleted = 0;
        for (const datasetChunk of this.chunkBatch(validDatasetIds)) {
          while (true) {
            // 先锁定并收集本批待删父行 ID，再按相同 ID 集合依次删父表与子表，
            // 既保持「父表 → 子表」锁序防孤儿/死锁，又避免按 dataset_id 误删并发新建标签的选项。
            const lockedRows = await this.selectForUpdate({
              tx: activeTx,
              skipLocked: false,
              limit: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
              buildQuery: (db) =>
                db
                  .selectFrom(DatasetCollectionTagV2TableName)
                  .select(['_id'])
                  .where('team_id', '=', normalizedTeamId)
                  .where('dataset_id', 'in', datasetChunk)
            });
            if (lockedRows.length === 0) {
              break;
            }
            const lockedTagIds = lockedRows.map((row) => row._id);
            const res = await exec
              .deleteFrom(DatasetCollectionTagV2TableName)
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', 'in', datasetChunk)
              .where('_id', 'in', lockedTagIds)
              .executeTakeFirst();
            totalDeleted += Number(res.numDeletedRows ?? 0n);
            await exec
              .deleteFrom(DatasetCollectionTagV2OptionTableName)
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', 'in', datasetChunk)
              .where('tag_id', 'in', lockedTagIds)
              .execute();
            if (lockedRows.length < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
              break;
            }
          }
        }
        return totalDeleted;
      }
    });
  }
}
