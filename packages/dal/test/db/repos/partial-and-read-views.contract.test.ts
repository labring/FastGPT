import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  GetDatasetTrainingErrorResponseSchema,
  GetTrainingErrorResponseSchema
} from '@fastgpt/global/openapi/core/dataset/training/api';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  createContractBackends,
  createOceanBaseExplainCapture,
  withOceanBaseQueryInterceptor,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { EvaluationRecoveryRepoToken } from '@fastgpt/dal/db/repos/evaluationRecovery/repo';
import { evaluationRecoveryMongoCollection } from '../../../db/repos/evaluationRecovery/mongo/schema';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import { DatasetTrainingErrorItemReadSchema } from '@fastgpt/dal/db/repos/datasetTrainingError/repo.type';
import { DAL_MONGO_COLLECTION_NAMES } from '../../../db/repos/_catalog/mongoCollectionNames';
import {
  getOceanBaseExecutor,
  sqlOceanBaseJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../db/oceanbase/base';
import { appMongoCollection } from '../../../db/repos/app/mongo/schema';
import { APP_OCEANBASE_DDL, AppTableName } from '../../../db/repos/app/oceanbase/table';
import { datasetCollectionMongoCollection } from '../../../db/repos/datasetCollection/mongo/schema';
import {
  DATASET_COLLECTION_OCEANBASE_DDL,
  DatasetCollectionTableName
} from '../../../db/repos/datasetCollection/oceanbase/table';
import { datasetDataMongoCollection } from '../../../db/repos/datasetData/mongo/schema';
import {
  DATASET_DATA_INDEX_OCEANBASE_DDL,
  DATASET_DATA_INDEXES_STATE,
  DATASET_DATA_OCEANBASE_DDL,
  DatasetDataIndexTableName,
  DatasetDataTableName
} from '../../../db/repos/datasetData/oceanbase/table';
import { datasetQaTrainingMongoCollection } from '../../../db/repos/datasetQaTraining/mongo/schema';
import {
  DATASET_QA_TRAINING_OCEANBASE_DDL,
  DatasetQaTrainingTableName
} from '../../../db/repos/datasetQaTraining/oceanbase/table';
import { datasetTrainingErrorMongoCollection } from '../../../db/repos/datasetTrainingError/mongo/schema';
import { evalItemMongoCollection } from '../../../db/repos/evalItem/mongo/schema';
import {
  EVAL_ITEM_OCEANBASE_DDL,
  EvalItemTableName
} from '../../../db/repos/evalItem/oceanbase/table';
import { evaluationMongoCollection } from '../../../db/repos/evaluation/mongo/schema';
import {
  EVALUATION_OCEANBASE_DDL,
  EvaluationTableName
} from '../../../db/repos/evaluation/oceanbase/table';

const datasetErrorBackends = createContractBackends({
  mongoCollections: [
    datasetCollectionMongoCollection,
    datasetQaTrainingMongoCollection,
    datasetDataMongoCollection,
    datasetTrainingErrorMongoCollection
  ],
  oceanBaseTables: [
    DatasetCollectionTableName,
    DatasetQaTrainingTableName,
    DatasetDataTableName,
    DatasetDataIndexTableName
  ],
  oceanBaseDdls: [
    DATASET_COLLECTION_OCEANBASE_DDL,
    DATASET_QA_TRAINING_OCEANBASE_DDL,
    DATASET_DATA_OCEANBASE_DDL,
    DATASET_DATA_INDEX_OCEANBASE_DDL
  ]
});

const evaluationRecoveryBackends = createContractBackends({
  mongoCollections: [
    appMongoCollection,
    evaluationMongoCollection,
    evalItemMongoCollection,
    evaluationRecoveryMongoCollection
  ],
  oceanBaseTables: [AppTableName, EvaluationTableName, EvalItemTableName],
  oceanBaseDdls: [APP_OCEANBASE_DDL, EVALUATION_OCEANBASE_DDL, EVAL_ITEM_OCEANBASE_DDL]
});

describe.each(datasetErrorBackends)(
  'CQRS DatasetTrainingErrorRepository dual-engine contract ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    const insertCollection = (params: {
      _id: string;
      teamId: string;
      tmbId: string;
      datasetId: string;
      name: string;
      type?: string;
      deleteTime?: Date | null;
      trainingStatus?: string | null;
      trainingParseStatus?: string | null;
      trainingParseErrorMsg?: string | null;
      fileId?: string | null;
      rawLink?: string | null;
    }) => {
      const training =
        params.trainingStatus !== undefined || params.trainingParseStatus !== undefined
          ? {
              ...(params.trainingStatus !== undefined && params.trainingStatus !== null
                ? { status: params.trainingStatus }
                : {}),
              ...(params.trainingParseStatus !== undefined && params.trainingParseStatus !== null
                ? {
                    parse: {
                      status: params.trainingParseStatus,
                      ...(params.trainingParseErrorMsg !== undefined
                        ? { errorMsg: params.trainingParseErrorMsg }
                        : {})
                    }
                  }
                : {})
            }
          : undefined;

      return ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
              row: {
                _id: new Types.ObjectId(params._id),
                teamId: new Types.ObjectId(params.teamId),
                tmbId: new Types.ObjectId(params.tmbId),
                datasetId: new Types.ObjectId(params.datasetId),
                name: params.name,
                type: params.type ?? DatasetCollectionTypeEnum.file,
                ...(params.deleteTime !== undefined ? { deleteTime: params.deleteTime } : {}),
                ...(training !== undefined ? { training } : {}),
                ...(params.fileId !== undefined ? { fileId: params.fileId } : {}),
                ...(params.rawLink !== undefined ? { rawLink: params.rawLink } : {})
              }
            }
          : {
              table: DatasetCollectionTableName,
              row: {
                _id: params._id,
                team_id: params.teamId,
                tmb_id: params.tmbId,
                dataset_id: params.datasetId,
                name: sqlOceanBaseUtf8Bin(params.name),
                type: params.type ?? DatasetCollectionTypeEnum.file,
                delete_time: params.deleteTime ?? null,
                training_status: params.trainingStatus ?? null,
                training_parse_status: params.trainingParseStatus ?? null,
                training_json: training !== undefined ? sqlOceanBaseJson(training) : null,
                file_id: sqlOceanBaseNullableUtf8Bin(params.fileId),
                raw_link: sqlOceanBaseNullableUtf8Bin(params.rawLink)
              }
            }
      );
    };

    const insertQa = (params: {
      _id?: string;
      teamId: string;
      tmbId: string;
      datasetId: string;
      collectionId: string;
      q?: string;
      chunkIndex?: number;
      status?: string;
      errorMsg?: string | null;
      dataMetadata?: unknown;
      createTime?: Date;
    }) => {
      const id = params._id ?? createEntityId();
      const now = params.createTime ?? new Date('2026-12-01T10:00:00.000Z');
      return ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.datasetQaTrainings,
              row: {
                _id: new Types.ObjectId(id),
                teamId: new Types.ObjectId(params.teamId),
                tmbId: new Types.ObjectId(params.tmbId),
                datasetId: new Types.ObjectId(params.datasetId),
                collectionId: new Types.ObjectId(params.collectionId),
                q: params.q ?? '',
                chunkIndex: params.chunkIndex ?? 0,
                status: params.status ?? 'active',
                ...(params.errorMsg !== undefined ? { errorMsg: params.errorMsg } : {}),
                ...(params.dataMetadata !== undefined ? { dataMetadata: params.dataMetadata } : {}),
                createTime: now,
                updateTime: now
              }
            }
          : {
              table: DatasetQaTrainingTableName,
              row: {
                _id: id,
                team_id: params.teamId,
                tmb_id: params.tmbId,
                dataset_id: params.datasetId,
                collection_id: params.collectionId,
                q: sqlOceanBaseUtf8Bin(params.q ?? ''),
                chunk_index: params.chunkIndex ?? 0,
                status: params.status ?? 'active',
                error_msg: sqlOceanBaseNullableUtf8Bin(params.errorMsg),
                data_metadata:
                  params.dataMetadata !== undefined ? sqlOceanBaseJson(params.dataMetadata) : null,
                create_time: now,
                update_time: now
              }
            }
      );
    };

    const insertChunk = async (params: {
      _id?: string;
      teamId: string;
      tmbId: string;
      datasetId: string;
      collectionId: string;
      indexStatus?: string | null;
      indexError?: boolean | null;
      indexErrorMsg?: string | null;
      q?: string;
      a?: string;
      chunkIndex?: number;
      metadata?: unknown;
      imageDescMap?: unknown;
      draftIndexes?: unknown;
      indexes?: readonly { type: string; dataId?: string; text: string }[];
      trainingIndexSize?: number | null;
    }) => {
      const id = params._id ?? createEntityId();
      if (ctx.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
          row: {
            _id: new Types.ObjectId(id),
            teamId: new Types.ObjectId(params.teamId),
            tmbId: new Types.ObjectId(params.tmbId),
            datasetId: new Types.ObjectId(params.datasetId),
            collectionId: new Types.ObjectId(params.collectionId),
            ...(params.indexStatus !== undefined ? { indexStatus: params.indexStatus } : {}),
            ...(params.indexError !== undefined ? { indexError: params.indexError } : {}),
            ...(params.indexErrorMsg !== undefined ? { indexErrorMsg: params.indexErrorMsg } : {}),
            q: params.q ?? '',
            ...(params.a !== undefined ? { a: params.a } : {}),
            chunkIndex: params.chunkIndex ?? 0,
            ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
            ...(params.imageDescMap !== undefined ? { imageDescMap: params.imageDescMap } : {}),
            ...(params.draftIndexes !== undefined ? { draftIndexes: params.draftIndexes } : {}),
            ...(params.indexes !== undefined ? { indexes: params.indexes } : {}),
            ...(params.trainingIndexSize !== undefined
              ? { trainingIndexSize: params.trainingIndexSize }
              : {})
          }
        });
        return id;
      }

      const indexItems = params.indexes;
      const indexesState = DATASET_DATA_INDEXES_STATE.array;
      await ctx.insertRawRow({
        table: DatasetDataTableName,
        row: {
          _id: id,
          team_id: params.teamId,
          tmb_id: params.tmbId,
          dataset_id: params.datasetId,
          collection_id: params.collectionId,
          index_status: params.indexStatus ?? null,
          index_error:
            params.indexError === undefined || params.indexError === null
              ? null
              : params.indexError
                ? 1
                : 0,
          index_error_msg: sqlOceanBaseNullableUtf8Bin(params.indexErrorMsg),
          q: sqlOceanBaseUtf8Bin(params.q ?? ''),
          a: sqlOceanBaseNullableUtf8Bin(params.a),
          chunk_index: params.chunkIndex ?? 0,
          metadata: params.metadata !== undefined ? sqlOceanBaseJson(params.metadata) : null,
          image_desc_map:
            params.imageDescMap !== undefined ? sqlOceanBaseJson(params.imageDescMap) : null,
          draft_indexes:
            params.draftIndexes !== undefined ? sqlOceanBaseJson(params.draftIndexes) : null,
          indexes_state: indexesState,
          training_index_size: params.trainingIndexSize ?? null
        }
      });
      if (indexItems !== undefined) {
        for (let seq = 0; seq < indexItems.length; seq += 1) {
          const item = indexItems[seq]!;
          await ctx.insertRawRow({
            table: DatasetDataIndexTableName,
            row: {
              dataset_data_id: id,
              seq,
              team_id: params.teamId,
              dataset_id: params.datasetId,
              collection_id: params.collectionId,
              index_type: item.type,
              vector_id: Buffer.from(item.dataId ?? `vec-${id}-${seq}`, 'utf8'),
              index_text: sqlOceanBaseUtf8Bin(item.text)
            }
          });
        }
      }
      return id;
    };

    it('queries DatasetTrainingErrorRepository across parse, QA, and chunk errors including structured pausedStatus and draft/child index fallback', async () => {
      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const colParseErr = createEntityId();
      const colPaused = createEntityId();
      const colPausedCapacity = createEntityId();
      const colQaErr = createEntityId();
      const colChunkErr = createEntityId();
      const colDeleting = createEntityId();
      const colFolder = createEntityId();
      const colTrailingFolder = createEntityId();
      const colTrailingSpace = createEntityId();

      // 0. 解析显式错误（含反斜杠、引号与 LIKE 通配符字符，验证 NO_BACKSLASH_ESCAPES 下无损读取）
      await insertCollection({
        _id: colParseErr,
        teamId,
        tmbId,
        datasetId,
        name: 'Parse Error.pdf',
        trainingStatus: 'active',
        trainingParseStatus: 'error',
        trainingParseErrorMsg: 'path C:\\tmp\\a "quoted" 100%_! fail'
      });

      // 1. 欠费暂停集合（training.status === 'paused_unpaid' 且 parse 处于 active）
      await insertCollection({
        _id: colPaused,
        teamId,
        tmbId,
        datasetId,
        name: 'Paused Doc.pdf',
        trainingStatus: 'paused_unpaid',
        trainingParseStatus: 'active'
      });

      // 1b. 容量不足暂停集合（training.status === 'paused_capacity' 且 parse 处于 active）
      await insertCollection({
        _id: colPausedCapacity,
        teamId,
        tmbId,
        datasetId,
        name: 'Capacity Paused Doc.pdf',
        trainingStatus: 'paused_capacity',
        trainingParseStatus: 'active'
      });

      // 2. QA 失败项 + 正在删除的集合（QA/分块必须排除）
      await insertCollection({
        _id: colQaErr,
        teamId,
        tmbId,
        datasetId,
        name: 'QA Error Doc.md'
      });
      await insertQa({
        teamId,
        tmbId,
        datasetId,
        collectionId: colQaErr,
        q: 'qa broken text',
        chunkIndex: 1,
        status: 'error',
        errorMsg: 'qa model timeout\\retry'
      });

      await insertCollection({
        _id: colDeleting,
        teamId,
        tmbId,
        datasetId,
        name: 'Deleting Doc.md',
        deleteTime: new Date('2026-12-01T12:00:00.000Z')
      });
      await insertQa({
        teamId,
        tmbId,
        datasetId,
        collectionId: colDeleting,
        q: 'deleted collection qa',
        status: 'error',
        errorMsg: 'should be ignored'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: colDeleting,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'should be ignored'
      });

      // 3. 分块最终失败项（SQL NULL draft_indexes 回退 dataset_data_indexes，errorMsg 为 null 时归一化为空串）
      await insertCollection({
        _id: colChunkErr,
        teamId,
        tmbId,
        datasetId,
        name: 'Chunk Error Doc.txt'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: colChunkErr,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: null,
        q: 'chunk failed text',
        chunkIndex: 2,
        indexes: [{ type: 'custom', text: 'fallback child index text' }]
      });

      // 4. 文件夹解析错误：total 计入，但 getCollectionPage.list 排除 folder（尾空格 'folder ' 不得误排除）
      await insertCollection({
        _id: colFolder,
        teamId,
        tmbId,
        datasetId,
        name: 'Folder With Error',
        type: DatasetCollectionTypeEnum.folder,
        trainingStatus: 'active',
        trainingParseStatus: 'error',
        trainingParseErrorMsg: 'folder parse error'
      });
      await insertCollection({
        _id: colTrailingFolder,
        teamId,
        tmbId,
        datasetId,
        name: 'Trailing Space Folder',
        type: `${DatasetCollectionTypeEnum.folder} `,
        trainingStatus: 'active',
        trainingParseStatus: 'error',
        trainingParseErrorMsg: 'trailing space folder parse error'
      });

      // 5. 尾空格脏状态（PAD SPACE 防护：'error ' / 'paused_unpaid ' 不得误命中）
      await insertCollection({
        _id: colTrailingSpace,
        teamId,
        tmbId,
        datasetId,
        name: 'Trailing Space Status Doc',
        trainingStatus: 'paused_unpaid ',
        trainingParseStatus: 'active '
      });
      await insertQa({
        teamId,
        tmbId,
        datasetId,
        collectionId: colTrailingSpace,
        status: 'error ',
        errorMsg: 'trailing space qa status'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: colTrailingSpace,
        indexStatus: `${DatasetDataIndexStageEnum.index} `,
        indexError: true,
        indexErrorMsg: 'trailing space chunk status'
      });

      expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: true })).toBe(true);
      expect(await repo.hasErrors({ teamId, datasetId, collectionIds: [] })).toBe(false);
      expect(await repo.hasErrors({ teamId, datasetId, collectionId: colTrailingSpace })).toBe(
        false
      );
      expect(await repo.hasErrors({ teamId, datasetId, collectionId: colDeleting })).toBe(false);

      const itemPage = await repo.getItemPage({
        scope: { teamId, datasetId },
        offset: 0,
        limit: 10
      });
      expect(itemPage.total).toBe(7);

      const parseErrItem = itemPage.items.find((item) => item.collectionId === colParseErr);
      expect(parseErrItem).toMatchObject({
        mode: TrainingModeEnum.parse,
        errorMsg: 'path C:\\tmp\\a "quoted" 100%_! fail'
      });
      expect(parseErrItem?.pausedStatus).toBeUndefined();

      const pausedItem = itemPage.items.find((item) => item.collectionId === colPaused);
      expect(pausedItem?.pausedStatus).toBe('paused_unpaid');
      expect(pausedItem?.errorMsg).toBeUndefined();

      const capacityPausedItem = itemPage.items.find(
        (item) => item.collectionId === colPausedCapacity
      );
      expect(capacityPausedItem?.pausedStatus).toBe('paused_capacity');
      expect(capacityPausedItem?.errorMsg).toBeUndefined();

      const qaItem = itemPage.items.find((item) => item.collectionId === colQaErr);
      expect(qaItem).toMatchObject({
        mode: TrainingModeEnum.qa,
        errorMsg: 'qa model timeout\\retry'
      });
      expect(qaItem?.pausedStatus).toBeUndefined();

      const chunkItem = itemPage.items.find((item) => item.collectionId === colChunkErr);
      expect(chunkItem).toMatchObject({
        mode: TrainingModeEnum.index,
        errorMsg: '',
        indexes: [{ type: 'custom', text: 'fallback child index text' }]
      });
      expect(chunkItem?.pausedStatus).toBeUndefined();

      // offset >= total 短路（含大整数边界，防 SeekDB INT64 溢出）
      expect(
        await repo.getItemPage({
          scope: { teamId, datasetId },
          offset: 999_999,
          limit: 10
        })
      ).toEqual({ items: [], total: 7 });

      const colPage = await repo.getCollectionPage({
        scope: { teamId, datasetId },
        offset: 0,
        limit: 10,
        itemLimit: 5
      });
      expect(colPage.total).toBe(7);
      expect(colPage.list.map((entry) => entry.collection._id).sort()).toEqual(
        [colParseErr, colPaused, colPausedCapacity, colQaErr, colChunkErr, colTrailingFolder].sort()
      );

      // 显式直连主库读取路径同样工作
      expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: false })).toBe(true);
    });

    it('enforces collectionId/collectionIds intersection, stable offset pagination, itemLimit=0/truncation, and error-over-paused precedence', async () => {
      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const colA = createEntityId();
      const colB = createEntityId();
      const colUnauthorized = createEntityId();

      await insertCollection({
        _id: colA,
        teamId,
        tmbId,
        datasetId,
        name: 'Col A.txt',
        trainingStatus: 'paused_unpaid'
      });
      const chunkIds = [createEntityId(), createEntityId(), createEntityId()].sort();
      // 反向插入两条同 chunkIndex=5 记录（先插较大 _id 的 chunkIds[1]），防止自然插入顺序掩盖 _id 副键排序
      await insertChunk({
        _id: chunkIds[1],
        teamId,
        tmbId,
        datasetId,
        collectionId: colA,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'second error same chunkIndex',
        q: 'chunk-1',
        chunkIndex: 5,
        indexes: []
      });
      await insertChunk({
        _id: chunkIds[0],
        teamId,
        tmbId,
        datasetId,
        collectionId: colA,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'explicit error wins over paused',
        q: 'chunk-0',
        chunkIndex: 5,
        indexes: []
      });
      await insertChunk({
        _id: chunkIds[2],
        teamId,
        tmbId,
        datasetId,
        collectionId: colA,
        indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed,
        indexErrorMsg: 'synonym rebuild failed',
        q: 'chunk-synonym',
        chunkIndex: 1,
        indexes: []
      });

      await insertCollection({
        _id: colB,
        teamId,
        tmbId,
        datasetId,
        name: 'Col B.txt'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: colB,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'colB error',
        q: 'chunk-b',
        chunkIndex: 1,
        indexes: []
      });

      await insertCollection({
        _id: colUnauthorized,
        teamId,
        tmbId,
        datasetId,
        name: 'Secret.txt'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: colUnauthorized,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'secret error',
        q: 'chunk-secret',
        chunkIndex: 1,
        indexes: []
      });

      // 1. collectionId 与 collectionIds 求交：空交集与非法范围统一返回无异常
      expect(
        await repo.hasErrors({
          teamId,
          datasetId,
          collectionId: colUnauthorized,
          collectionIds: [colA, colB]
        })
      ).toBe(false);
      expect(
        await repo.getItemPage({
          scope: { teamId, datasetId, collectionId: colUnauthorized, collectionIds: [colA, colB] },
          offset: 0,
          limit: 10
        })
      ).toEqual({ items: [], total: 0 });
      expect(
        await repo.getCollectionPage({
          scope: { teamId: 'bad-id', datasetId },
          offset: 0,
          limit: 10,
          itemLimit: 5
        })
      ).toEqual({ list: [], total: 0 });

      // 2. 合法交集 + 显式错误优先于 pausedStatus + rebuildSynonymFailed 映射 + offset > 0 翻页稳定排序
      const page1 = await repo.getItemPage({
        scope: { teamId, datasetId, collectionId: colA, collectionIds: [colA, colB] },
        offset: 0,
        limit: 2
      });
      const page2 = await repo.getItemPage({
        scope: { teamId, datasetId, collectionId: colA, collectionIds: [colA, colB] },
        offset: 2,
        limit: 2
      });
      expect(page1.total).toBe(3);
      expect(page2.total).toBe(3);
      expect(page1.items.map((item) => item._id)).toEqual([chunkIds[2], chunkIds[0]]);
      expect(page2.items.map((item) => item._id)).toEqual([chunkIds[1]]);

      expect(page1.items[0]).toMatchObject({
        _id: chunkIds[2],
        mode: TrainingModeEnum.rebuildSynonym,
        errorMsg: 'synonym rebuild failed'
      });
      expect(page1.items[0]?.pausedStatus).toBeUndefined();
      expect(page1.items[1]).toMatchObject({
        _id: chunkIds[0],
        mode: TrainingModeEnum.index,
        errorMsg: 'explicit error wins over paused'
      });
      expect(page1.items[1]?.pausedStatus).toBeUndefined();

      // 3. getCollectionPage：limit <= 0 返回 0，itemLimit = 0 保留集合 total、list 为空，offset > 0 正常翻页，itemLimit 截断预览
      expect(
        await repo.getCollectionPage({
          scope: { teamId, datasetId, collectionIds: [colA, colB] },
          offset: 0,
          limit: 0,
          itemLimit: 5
        })
      ).toEqual({ list: [], total: 0 });

      expect(
        await repo.getCollectionPage({
          scope: { teamId, datasetId, collectionIds: [colA, colB] },
          offset: 0,
          limit: 10,
          itemLimit: 0
        })
      ).toEqual({ list: [], total: 2 });

      const colPage1 = await repo.getCollectionPage({
        scope: { teamId, datasetId, collectionIds: [colA, colB] },
        offset: 0,
        limit: 1,
        itemLimit: 1
      });
      const colPage2 = await repo.getCollectionPage({
        scope: { teamId, datasetId, collectionIds: [colA, colB] },
        offset: 1,
        limit: 1,
        itemLimit: 1
      });
      expect(colPage1.total).toBe(2);
      expect(colPage2.total).toBe(2);
      expect(colPage1.list).toHaveLength(1);
      expect(colPage2.list).toHaveLength(1);
      expect([colPage1.list[0].collection._id, colPage2.list[0].collection._id].sort()).toEqual(
        [colA, colB].sort()
      );
      const colAEntry = [...colPage1.list, ...colPage2.list].find(
        (entry) => entry.collection._id === colA
      );
      expect(colAEntry?.errorCount).toBe(3);
      expect(colAEntry?.items).toHaveLength(1);
      expect(colAEntry?.items[0]?._id).toBe(page1.items[0]?._id);
    });

    it('tolerates legacy unknown index types, non-plain metadata, and non-string imageDescMap entries identically across backends', async () => {
      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const collectionId = createEntityId();
      const unknownIndexChunkId = createEntityId();
      const scalarMetadataChunkId = createEntityId();
      const dateMetadataChunkId = createEntityId();
      const oidMetadataChunkId = createEntityId();
      const mixedImageDescChunkId = createEntityId();
      const jsonNullStrDraftChunkId = createEntityId();
      const nestedDate = new Date('2026-01-02T00:00:00.000Z');

      await insertCollection({
        _id: collectionId,
        teamId,
        tmbId,
        datasetId,
        name: 'Legacy Dirty Chunks.txt'
      });

      const inserts: Promise<unknown>[] = [
        insertChunk({
          _id: unknownIndexChunkId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'unknown index type err',
          q: 'chunk-unknown-index',
          chunkIndex: 1,
          metadata: {
            source: 'pdf',
            createdAt: ctx.dialect === 'mongo' ? nestedDate : nestedDate.toISOString()
          },
          draftIndexes: [{ type: 'future_index_type', text: 'future vector text' }],
          indexes: [{ type: 'custom', text: 'should not override draftIndexes' }]
        }),
        insertChunk({
          _id: scalarMetadataChunkId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'scalar metadata err',
          q: 'chunk-scalar-metadata',
          chunkIndex: 2,
          metadata: 'legacy-string',
          draftIndexes: []
        }),
        insertChunk({
          _id: mixedImageDescChunkId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'mixed imageDescMap err',
          q: 'chunk-mixed-image-desc',
          chunkIndex: 5,
          imageDescMap: { img1: 'ok', img2: 123, img3: null },
          draftIndexes: 'legacy-scalar-indexes',
          indexes: [{ type: 'custom', text: 'should not fall back when draftIndexes is scalar' }]
        }),
        // JSON 字符串 "null" 仍为非 null 标量，不得被二次 JSON.parse 后误触发回退。
        insertChunk({
          _id: jsonNullStrDraftChunkId,
          teamId,
          tmbId,
          datasetId,
          collectionId,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'json string null draftIndexes err',
          q: 'chunk-json-null-str',
          chunkIndex: 6,
          draftIndexes: 'null',
          indexes: [{ type: 'custom', text: 'must not fallback from string null' }]
        })
      ];
      if (ctx.dialect === 'mongo') {
        inserts.push(
          insertChunk({
            _id: dateMetadataChunkId,
            teamId,
            tmbId,
            datasetId,
            collectionId,
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'bson date metadata err',
            q: 'chunk-date-metadata',
            chunkIndex: 3,
            metadata: new Date('2026-01-01T00:00:00.000Z'),
            indexes: []
          }),
          insertChunk({
            _id: oidMetadataChunkId,
            teamId,
            tmbId,
            datasetId,
            collectionId,
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'bson objectId metadata err',
            q: 'chunk-oid-metadata',
            chunkIndex: 4,
            metadata: new Types.ObjectId(),
            indexes: []
          })
        );
      }
      await Promise.all(inserts);

      const expectedCount = ctx.dialect === 'mongo' ? 6 : 4;
      expect(await repo.hasErrors({ teamId, datasetId })).toBe(true);

      const itemPage = await repo.getItemPage({
        scope: { teamId, datasetId, collectionId },
        offset: 0,
        limit: 10
      });
      expect(itemPage.total).toBe(expectedCount);
      expect(itemPage.items).toHaveLength(expectedCount);

      const unknownIndexItem = itemPage.items.find((item) => item._id === unknownIndexChunkId);
      expect(unknownIndexItem?.indexes).toEqual([
        { type: UNKNOWN_ENUM_VALUE, text: 'future vector text' }
      ]);
      expect(unknownIndexItem?.dataMetadata).toEqual({
        source: 'pdf',
        createdAt: ctx.dialect === 'mongo' ? nestedDate : nestedDate.toISOString()
      });

      const badMetaIds =
        ctx.dialect === 'mongo'
          ? [scalarMetadataChunkId, dateMetadataChunkId, oidMetadataChunkId]
          : [scalarMetadataChunkId];
      for (const badId of badMetaIds) {
        const badMetaItem = itemPage.items.find((item) => item._id === badId);
        expect(badMetaItem?.dataMetadata).toBeUndefined();
      }
      const scalarMetaItem = itemPage.items.find((item) => item._id === scalarMetadataChunkId);
      expect(scalarMetaItem?.indexes).toEqual([]);

      const mixedImageDescItem = itemPage.items.find((item) => item._id === mixedImageDescChunkId);
      expect(mixedImageDescItem?.imageDescMap).toEqual({ img1: 'ok' });
      expect(mixedImageDescItem?.indexes).toEqual([]);

      const jsonNullStrItem = itemPage.items.find((item) => item._id === jsonNullStrDraftChunkId);
      expect(jsonNullStrItem?.indexes).toEqual([]);

      const colPage = await repo.getCollectionPage({
        scope: { teamId, datasetId },
        offset: 0,
        limit: 10,
        itemLimit: 10
      });
      expect(colPage.total).toBe(1);
      expect(colPage.list).toHaveLength(1);
      expect(colPage.list[0].errorCount).toBe(expectedCount);
      expect(colPage.list[0].items).toHaveLength(expectedCount);

      // 验证 DAL 归一化结果直接通过对外 OpenAPI 响应契约校验
      expect(
        GetTrainingErrorResponseSchema.parse({
          total: itemPage.total,
          list: itemPage.items
        }).list
      ).toHaveLength(expectedCount);
      expect(
        GetDatasetTrainingErrorResponseSchema.parse({
          total: colPage.total,
          list: colPage.list.map(({ collection, items, errorCount }) => ({
            collection: {
              _id: collection._id,
              collectionId: collection._id,
              name: collection.name,
              type: collection.type
            },
            items,
            errorCount,
            hasMoreItems: items.length < errorCount
          }))
        }).list[0].items
      ).toHaveLength(expectedCount);
    });

    it('degrades unknown persisted collection.type, item.mode, and pausedStatus instead of dropping or corrupting error views', async () => {
      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const unknownTypeColId = createEntityId();

      await insertCollection({
        _id: unknownTypeColId,
        teamId,
        tmbId,
        datasetId,
        name: 'Future Source Doc',
        type: 'future_source_v2'
      });
      await insertChunk({
        teamId,
        tmbId,
        datasetId,
        collectionId: unknownTypeColId,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'future collection error',
        q: 'chunk-in-future-collection',
        chunkIndex: 0,
        indexes: []
      });

      const colPage = await repo.getCollectionPage({
        scope: { teamId, datasetId },
        offset: 0,
        limit: 10,
        itemLimit: 10
      });
      expect(colPage.total).toBe(1);
      expect(colPage.list).toHaveLength(1);
      expect(colPage.list[0].collection.type).toBe(UNKNOWN_ENUM_VALUE);
      expect(colPage.list[0].items).toHaveLength(1);
      expect(
        GetDatasetTrainingErrorResponseSchema.parse({
          total: colPage.total,
          list: colPage.list.map(({ collection, items, errorCount }) => ({
            collection: {
              _id: collection._id,
              collectionId: collection._id,
              name: collection.name,
              type: collection.type
            },
            items,
            errorCount,
            hasMoreItems: items.length < errorCount
          }))
        }).list[0].collection.type
      ).toBe(UNKNOWN_ENUM_VALUE);

      const parsedUnknownItem = DatasetTrainingErrorItemReadSchema.parse({
        _id: createEntityId(),
        teamId,
        tmbId,
        datasetId,
        collectionId: unknownTypeColId,
        expireAt: new Date(0),
        lockTime: new Date(0),
        mode: 'future_mode_v2',
        pausedStatus: 'paused_future_quota',
        indexes: []
      });
      expect(parsedUnknownItem.mode).toBe(UNKNOWN_ENUM_VALUE);
      expect(parsedUnknownItem.pausedStatus).toBeUndefined();

      const parsedNullPaused = DatasetTrainingErrorItemReadSchema.parse({
        _id: createEntityId(),
        teamId,
        tmbId,
        datasetId,
        collectionId: unknownTypeColId,
        expireAt: new Date(0),
        lockTime: new Date(0),
        mode: TrainingModeEnum.parse,
        pausedStatus: null,
        indexes: []
      });
      expect(parsedNullPaused.pausedStatus).toBeUndefined();
    });

    it('matches Mongo semantics for normal, soft-deleted, and missing parent collections across all entries', async () => {
      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const dsNormal = createEntityId();
      const dsDeleted = createEntityId();
      const dsMissing = createEntityId();
      const colNormal = createEntityId();
      const colDeleted = createEntityId();
      const colMissing = createEntityId();

      const seedChildren = async ({
        datasetId,
        collectionId,
        includeNonError
      }: {
        datasetId: string;
        collectionId: string;
        includeNonError?: boolean;
      }) => {
        const qaErrId = createEntityId();
        const chunkErrId = createEntityId();
        const chunkRebuildErrId = createEntityId();
        await Promise.all([
          insertQa({
            _id: qaErrId,
            teamId,
            tmbId,
            datasetId,
            collectionId,
            status: 'error',
            errorMsg: 'qa err'
          }),
          insertChunk({
            _id: chunkErrId,
            teamId,
            tmbId,
            datasetId,
            collectionId,
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'chunk err',
            q: 'chunk err',
            chunkIndex: 1,
            indexes: []
          }),
          insertChunk({
            _id: chunkRebuildErrId,
            teamId,
            tmbId,
            datasetId,
            collectionId,
            indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
            indexErrorMsg: 'rebuild err',
            q: 'rebuild err',
            chunkIndex: 2,
            indexes: []
          }),
          ...(includeNonError
            ? [
                insertQa({
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId,
                  status: 'active'
                }),
                insertChunk({
                  teamId,
                  tmbId,
                  datasetId,
                  collectionId,
                  indexStatus: DatasetDataIndexStageEnum.index,
                  q: 'pending chunk',
                  chunkIndex: 3,
                  indexes: []
                })
              ]
            : [])
        ]);
        return [qaErrId, chunkErrId, chunkRebuildErrId].sort();
      };

      await insertCollection({
        _id: colNormal,
        teamId,
        tmbId,
        datasetId: dsNormal,
        name: 'Normal Parent.txt'
      });
      await insertCollection({
        _id: colDeleted,
        teamId,
        tmbId,
        datasetId: dsDeleted,
        name: 'Deleted Parent.txt',
        deleteTime: new Date('2026-12-01T00:00:00.000Z')
      });
      const normalIds = await seedChildren({ datasetId: dsNormal, collectionId: colNormal });
      await seedChildren({ datasetId: dsDeleted, collectionId: colDeleted });
      const missingIds = await seedChildren({
        datasetId: dsMissing,
        collectionId: colMissing,
        includeNonError: true
      });

      // 1. 正常父集合：hasErrors=true / 明细 total=3 / 集合 total=1 / list.length=1
      expect(await repo.hasErrors({ teamId, datasetId: dsNormal })).toBe(true);
      const normalItems = await repo.getItemPage({
        scope: { teamId, datasetId: dsNormal },
        offset: 0,
        limit: 10
      });
      expect(normalItems.total).toBe(3);
      expect(normalItems.items.map((item) => item._id).sort()).toEqual(normalIds);
      const normalCols = await repo.getCollectionPage({
        scope: { teamId, datasetId: dsNormal },
        offset: 0,
        limit: 10,
        itemLimit: 5
      });
      expect(normalCols.total).toBe(1);
      expect(normalCols.list).toHaveLength(1);
      expect(normalCols.list[0]?.errorCount).toBe(3);

      // 2. 已软删父集合：hasErrors=false / 明细 total=0 / 集合 total=0 / list.length=0
      expect(await repo.hasErrors({ teamId, datasetId: dsDeleted })).toBe(false);
      expect(
        await repo.getItemPage({
          scope: { teamId, datasetId: dsDeleted },
          offset: 0,
          limit: 10
        })
      ).toEqual({ items: [], total: 0 });
      expect(
        await repo.getCollectionPage({
          scope: { teamId, datasetId: dsDeleted },
          offset: 0,
          limit: 10,
          itemLimit: 5
        })
      ).toEqual({ list: [], total: 0 });

      // 3. 缺失父集合（历史残留孤儿行）：保留显式失败与重建失败，不误报 active/pending；集合 total=1 但无法回表集合故 list.length=0
      expect(await repo.hasErrors({ teamId, datasetId: dsMissing })).toBe(true);
      const missingItems = await repo.getItemPage({
        scope: { teamId, datasetId: dsMissing },
        offset: 0,
        limit: 10
      });
      expect(missingItems.total).toBe(3);
      expect(missingItems.items.map((item) => item._id).sort()).toEqual(missingIds);
      expect(missingItems.items.every((item) => item.pausedStatus === undefined)).toBe(true);
      expect(missingItems.items.every((item) => item.lockTime.getTime() === 0)).toBe(true);
      const missingCols = await repo.getCollectionPage({
        scope: { teamId, datasetId: dsMissing },
        offset: 0,
        limit: 10,
        itemLimit: 5
      });
      expect(missingCols.total).toBe(1);
      expect(missingCols.list).toHaveLength(0);
    });

    it('chunks >1600 collectionIds under OceanBase param budget, handles NO_BACKSLASH_ESCAPES, and passes SeekDB EXPLAIN without full table scans', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const targetTeamId = createEntityId();
      const targetDatasetId = createEntityId();
      const targetTmbId = createEntityId();
      const noiseTeamId = createEntityId();
      const noiseDatasetId = createEntityId();

      // 1. NO_BACKSLASH_ESCAPES 会话全链路闭环（覆盖 parse/qa/chunk/getCollectionPage + folder 尾空格）
      const originalSqlModeRes = await sql<{
        mode: string;
      }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
      const originalSqlMode = originalSqlModeRes.rows[0]?.mode ?? '';
      try {
        await sql
          .raw(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`)
          .execute(obDb);
        const colNsId = createEntityId();
        const colNsQaId = createEntityId();
        const colNsChunkId = createEntityId();
        const colNsFolderSpaceId = createEntityId();
        await insertCollection({
          _id: colNsId,
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          name: 'NS\\Doc%_!',
          trainingStatus: 'active',
          trainingParseStatus: 'error',
          trainingParseErrorMsg: 'bs\\msg "ok" %_!'
        });
        await insertCollection({
          _id: colNsQaId,
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          name: 'NS\\Qa%_!'
        });
        await insertQa({
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          collectionId: colNsQaId,
          q: 'qa\\q "1" %_!',
          status: 'error',
          errorMsg: 'qa\\err "2" %_!',
          dataMetadata: { path: 'a\\b\\c' }
        });
        await insertCollection({
          _id: colNsChunkId,
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          name: 'NS\\Chunk%_!'
        });
        await insertChunk({
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          collectionId: colNsChunkId,
          q: 'ch\\q "1" %_!',
          a: 'ch\\a "2" %_!',
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true,
          indexErrorMsg: 'ch\\err "3" %_!',
          metadata: { key: 'm\\v' },
          imageDescMap: { img: 'd\\v' },
          draftIndexes: [{ type: 'custom', text: 'idx\\v "ok"' }]
        });
        await insertCollection({
          _id: colNsFolderSpaceId,
          teamId: targetTeamId,
          tmbId: targetTmbId,
          datasetId: targetDatasetId,
          name: 'NS\\FolderSpace',
          type: `${DatasetCollectionTypeEnum.folder} `,
          trainingStatus: 'active',
          trainingParseStatus: 'error',
          trainingParseErrorMsg: 'fs\\err'
        });
        const page = await repo.getItemPage({
          scope: { teamId: targetTeamId, datasetId: targetDatasetId },
          offset: 0,
          limit: 10
        });
        expect(page.total).toBe(4);
        expect(page.items.find((i) => i.collectionId === colNsId)?.errorMsg).toBe(
          'bs\\msg "ok" %_!'
        );
        expect(page.items.find((i) => i.collectionId === colNsQaId)).toMatchObject({
          q: 'qa\\q "1" %_!',
          errorMsg: 'qa\\err "2" %_!',
          dataMetadata: { path: 'a\\b\\c' }
        });
        expect(page.items.find((i) => i.collectionId === colNsChunkId)).toMatchObject({
          q: 'ch\\q "1" %_!',
          a: 'ch\\a "2" %_!',
          errorMsg: 'ch\\err "3" %_!',
          dataMetadata: { key: 'm\\v' },
          imageDescMap: { img: 'd\\v' },
          indexes: [{ type: 'custom', text: 'idx\\v "ok"' }]
        });
        const colPageNs = await repo.getCollectionPage({
          scope: { teamId: targetTeamId, datasetId: targetDatasetId },
          offset: 0,
          limit: 10,
          itemLimit: 5
        });
        expect(colPageNs.total).toBe(4);
        expect(colPageNs.list.map((e) => e.collection._id)).toContain(colNsFolderSpaceId);
        const verifyMode = await sql<{
          mode: string;
        }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
        expect(verifyMode.rows[0]?.mode).toContain('NO_BACKSLASH_ESCAPES');
      } finally {
        await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(obDb);
      }

      // 2. 写入主目标 + 多租户噪声行（覆盖全部 4 张表），执行 ANALYZE TABLE
      await ctx.clearAll();
      const targetColParseErr = createEntityId();
      const targetColPaused = createEntityId();
      const targetColDeleting = createEntityId();
      const targetColQa = createEntityId();
      const targetColChunk = createEntityId();

      await insertCollection({
        _id: targetColParseErr,
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        name: 'Target Parse Err',
        trainingStatus: 'active',
        trainingParseStatus: 'error',
        trainingParseErrorMsg: 'parse err'
      });
      await insertCollection({
        _id: targetColPaused,
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        name: 'Target Paused',
        trainingStatus: 'paused_unpaid',
        trainingParseStatus: 'active'
      });
      await insertCollection({
        _id: targetColDeleting,
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        name: 'Target Deleting',
        deleteTime: new Date('2026-12-01T00:00:00.000Z')
      });
      await insertCollection({
        _id: targetColQa,
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        name: 'Target QA'
      });
      await insertCollection({
        _id: targetColChunk,
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        name: 'Target Chunk'
      });

      await insertQa({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        collectionId: targetColQa,
        status: 'error',
        errorMsg: 'qa err'
      });
      await insertQa({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        collectionId: targetColPaused,
        status: 'active'
      });
      await insertChunk({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        collectionId: targetColChunk,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'chunk err',
        draftIndexes: null,
        indexes: [{ type: 'custom', text: 'idx fallback' }]
      });
      await insertChunk({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        collectionId: targetColChunk,
        indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
        indexErrorMsg: 'rebuild err',
        indexes: []
      });
      await insertChunk({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: targetDatasetId,
        collectionId: targetColPaused,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexes: []
      });

      // 多租户/同域多区间噪声行（批量多行 INSERT 提速）
      const noiseCols: Record<string, unknown>[] = [];
      const noiseQas: Record<string, unknown>[] = [];
      const noiseChunks: Record<string, unknown>[] = [];
      const noiseIdxs: Record<string, unknown>[] = [];
      const noiseNow = new Date('2026-12-01T10:00:00.000Z');
      for (let i = 0; i < 60; i += 1) {
        const cId = createEntityId();
        const dId = createEntityId();
        const isSameTeam = i < 20;
        const tId = isSameTeam ? targetTeamId : noiseTeamId;
        const dsId = isSameTeam ? createEntityId() : noiseDatasetId;
        noiseCols.push({
          _id: cId,
          team_id: tId,
          tmb_id: targetTmbId,
          dataset_id: dsId,
          name: `Noise ${i}`,
          type: DatasetCollectionTypeEnum.file,
          training_status: i % 5 === 0 ? 'paused_unpaid' : 'active',
          training_parse_status: i % 7 === 0 ? 'error' : 'active'
        });
        noiseQas.push({
          _id: createEntityId(),
          team_id: tId,
          tmb_id: targetTmbId,
          dataset_id: dsId,
          collection_id: cId,
          q: '',
          chunk_index: i,
          status: i % 3 === 0 ? 'error' : 'active',
          create_time: noiseNow,
          update_time: noiseNow
        });
        noiseChunks.push({
          _id: dId,
          team_id: tId,
          tmb_id: targetTmbId,
          dataset_id: dsId,
          collection_id: cId,
          q: '',
          chunk_index: i,
          index_status:
            i % 4 === 0 ? DatasetDataIndexStageEnum.index : DatasetDataIndexStatusEnum.indexed,
          index_error: i % 4 === 0 ? 1 : 0,
          draft_indexes: null,
          indexes_state: DATASET_DATA_INDEXES_STATE.array
        });
        noiseIdxs.push({
          dataset_data_id: dId,
          seq: 0,
          team_id: tId,
          dataset_id: dsId,
          collection_id: cId,
          index_type: 'custom',
          vector_id: Buffer.from(`noise-vec-${i}`, 'utf8'),
          index_text: `noise-idx-${i}`
        });
      }
      await obDb.insertInto(DatasetCollectionTableName).values(noiseCols).execute();
      await obDb.insertInto(DatasetQaTrainingTableName).values(noiseQas).execute();
      await obDb.insertInto(DatasetDataTableName).values(noiseChunks).execute();
      await obDb.insertInto(DatasetDataIndexTableName).values(noiseIdxs).execute();

      // 2b. 隔离作用域（覆盖 hasErrors 第 2–7 条 LIMIT 1 与 >400 软删集合下 LEFT JOIN 过滤）
      const dsParsePaused = createEntityId();
      const dsQaError = createEntityId();
      const dsQaPaused = createEntityId();
      const dsChunkError = createEntityId();
      const dsRebuildFailed = createEntityId();
      const dsChunkPaused = createEntityId();
      const dsManyDeleting = createEntityId();
      const dsManyDeletingChunks = createEntityId();
      const dsManyDeletingRebuild = createEntityId();

      const colPP = createEntityId();
      const colQE = createEntityId();
      const colQP = createEntityId();
      const colCE = createEntityId();
      const colRF = createEntityId();
      const colCP = createEntityId();
      const colLiveAfterDeleting = 'ffffffffffffffffffffff99';
      const colLiveChunks = 'ffffffffffffffffffffff98';
      const colLiveRebuild = 'ffffffffffffffffffffff97';

      await obDb
        .insertInto(DatasetCollectionTableName)
        .values([
          {
            _id: colPP,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsParsePaused,
            name: 'PP',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'active'
          },
          {
            _id: colQE,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsQaError,
            name: 'QE',
            type: DatasetCollectionTypeEnum.file
          },
          {
            _id: colQP,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsQaPaused,
            name: 'QP',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          },
          {
            _id: colCE,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsChunkError,
            name: 'CE',
            type: DatasetCollectionTypeEnum.file
          },
          {
            _id: colRF,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsRebuildFailed,
            name: 'RF',
            type: DatasetCollectionTypeEnum.file
          },
          {
            _id: colCP,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsChunkPaused,
            name: 'CP',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          },
          {
            _id: colLiveAfterDeleting,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsManyDeleting,
            name: 'Live After 401 Deleting',
            type: DatasetCollectionTypeEnum.file
          },
          {
            _id: colLiveChunks,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsManyDeletingChunks,
            name: 'Live Chunks After 401 Deleting',
            type: DatasetCollectionTypeEnum.file
          },
          {
            _id: colLiveRebuild,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsManyDeletingRebuild,
            name: 'Live Rebuild After 401 Deleting',
            type: DatasetCollectionTypeEnum.file
          }
        ])
        .execute();

      const delColIds: string[] = [];
      const delColRows: Record<string, unknown>[] = [];
      const delQaRows: Record<string, unknown>[] = [];
      const delChunkRows: Record<string, unknown>[] = [];
      for (let i = 0; i < 401; i += 1) {
        const dcId = `000000000000000000000${String(i).padStart(3, '0')}`;
        delColIds.push(dcId);
        delColRows.push({
          _id: dcId,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyDeleting,
          name: `Del ${i}`,
          type: DatasetCollectionTypeEnum.file,
          delete_time: noiseNow
        });
      }
      // 前 105 条属于严格小于存活集合 collection_id 的软删集合，验证 SQL JOIN 在前批全被排除后仍能找到存活记录
      for (let i = 0; i < 105; i += 1) {
        const prefix = `000000000000000000000${String(i).padStart(3, '0')}`;
        delQaRows.push({
          _id: prefix,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyDeleting,
          collection_id: delColIds[i]!,
          q: '',
          chunk_index: i,
          status: 'error',
          create_time: noiseNow,
          update_time: noiseNow
        });
        delChunkRows.push({
          _id: prefix,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyDeleting,
          collection_id: delColIds[i]!,
          q: '',
          chunk_index: i,
          index_status: DatasetDataIndexStageEnum.index,
          index_error: 1,
          indexes_state: DATASET_DATA_INDEXES_STATE.array
        });
      }
      const liveQaId = 'ffffffffffffffffffffff01';
      const liveChunkId = 'ffffffffffffffffffffff02';
      delQaRows.push({
        _id: liveQaId,
        team_id: targetTeamId,
        tmb_id: targetTmbId,
        dataset_id: dsManyDeleting,
        collection_id: colLiveAfterDeleting,
        q: 'live qa',
        chunk_index: 1,
        status: 'error',
        error_msg: 'live qa err',
        create_time: noiseNow,
        update_time: noiseNow
      });
      delChunkRows.push({
        _id: liveChunkId,
        team_id: targetTeamId,
        tmb_id: targetTmbId,
        dataset_id: dsManyDeleting,
        collection_id: colLiveAfterDeleting,
        q: 'live chunk',
        chunk_index: 2,
        index_status: DatasetDataIndexStageEnum.index,
        index_error: 1,
        index_error_msg: 'live chunk err',
        indexes_state: DATASET_DATA_INDEXES_STATE.array
      });
      await obDb.insertInto(DatasetCollectionTableName).values(delColRows).execute();
      await obDb
        .insertInto(DatasetQaTrainingTableName)
        .values([
          {
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsQaError,
            collection_id: colQE,
            q: '',
            status: 'error',
            create_time: noiseNow,
            update_time: noiseNow
          },
          {
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsQaPaused,
            collection_id: colQP,
            q: '',
            status: 'active',
            create_time: noiseNow,
            update_time: noiseNow
          },
          ...delQaRows
        ])
        .execute();
      await obDb
        .insertInto(DatasetDataTableName)
        .values([
          {
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsChunkError,
            collection_id: colCE,
            q: '',
            index_status: DatasetDataIndexStageEnum.index,
            index_error: 1,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          },
          {
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsRebuildFailed,
            collection_id: colRF,
            q: '',
            index_status: DatasetDataIndexStatusEnum.rebuildIndexFailed,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          },
          {
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsChunkPaused,
            collection_id: colCP,
            q: '',
            index_status: DatasetDataIndexStageEnum.index,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          },
          ...delChunkRows
        ])
        .execute();

      const seedManyDeletingChunksDataset = async ({
        datasetId,
        liveCollectionId,
        indexStatus,
        indexError
      }: {
        datasetId: string;
        liveCollectionId: string;
        indexStatus: string;
        indexError: number | null;
      }) => {
        const extraDelCols: Record<string, unknown>[] = [];
        const extraDelIds: string[] = [];
        const extraChunks: Record<string, unknown>[] = [];
        for (let i = 0; i < 401; i += 1) {
          const dcId = createEntityId();
          extraDelIds.push(dcId);
          extraDelCols.push({
            _id: dcId,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: datasetId,
            name: `DelChunk ${i}`,
            type: DatasetCollectionTypeEnum.file,
            delete_time: noiseNow
          });
        }
        // 严格按递增排序取前 105 个软删集合（均小于 ffffffffffffffffffffff9x），迫使游标翻过第 1/2 页
        const sortedDelIds = [...extraDelIds].sort();
        for (let i = 0; i < 105; i += 1) {
          extraChunks.push({
            _id: createEntityId(),
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: datasetId,
            collection_id: sortedDelIds[i]!,
            q: '',
            chunk_index: i,
            index_status: indexStatus,
            index_error: indexError,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          });
        }
        extraChunks.push({
          _id: createEntityId(),
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: datasetId,
          collection_id: liveCollectionId,
          q: 'live chunk after 401 deleting',
          chunk_index: 1,
          index_status: indexStatus,
          index_error: indexError,
          indexes_state: DATASET_DATA_INDEXES_STATE.array
        });
        await obDb.insertInto(DatasetCollectionTableName).values(extraDelCols).execute();
        await obDb.insertInto(DatasetDataTableName).values(extraChunks).execute();
      };
      await seedManyDeletingChunksDataset({
        datasetId: dsManyDeletingChunks,
        liveCollectionId: colLiveChunks,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: 1
      });
      await seedManyDeletingChunksDataset({
        datasetId: dsManyDeletingRebuild,
        liveCollectionId: colLiveRebuild,
        indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
        indexError: null
      });

      await sql
        .raw(
          `ANALYZE TABLE \`${DatasetCollectionTableName}\`, \`${DatasetQaTrainingTableName}\`, \`${DatasetDataTableName}\`, \`${DatasetDataIndexTableName}\``
        )
        .execute(obDb);

      // 3. 参数预算压测：将 400 个软删集合 ID 真正纳入 collectionIds 并把存活集合放在后续分片，断言单语句参数 <= 1500
      const dsBudget400 = createEntityId();
      const budgetDelIds: string[] = [];
      const budgetDelCols: Record<string, unknown>[] = [];
      for (let i = 0; i < 400; i += 1) {
        const delId = createEntityId();
        budgetDelIds.push(delId);
        budgetDelCols.push({
          _id: delId,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsBudget400,
          name: `BudgetDel ${i}`,
          type: DatasetCollectionTypeEnum.file,
          delete_time: noiseNow
        });
      }
      const budgetLiveColId = 'feffffffffffffffffffffff';
      budgetDelCols.push({
        _id: budgetLiveColId,
        team_id: targetTeamId,
        tmb_id: targetTmbId,
        dataset_id: dsBudget400,
        name: 'Budget Live',
        type: DatasetCollectionTypeEnum.file
      });
      await obDb.insertInto(DatasetCollectionTableName).values(budgetDelCols).execute();
      await insertChunk({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: dsBudget400,
        collectionId: budgetDelIds[0]!,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'deleted budget chunk must be excluded by NOT IN',
        indexes: []
      });
      await insertChunk({
        teamId: targetTeamId,
        tmbId: targetTmbId,
        datasetId: dsBudget400,
        collectionId: budgetLiveColId,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'budget chunk',
        indexes: []
      });

      const budgetLiveColLastId = budgetLiveColId;
      // 按 UTF-8 升序把存活集合 ID 排到末尾分片，避免 sort 后提前落入首片。
      const sortedBudgetDelIds = [...budgetDelIds].sort();
      const fillerIds: string[] = [];
      for (let i = 0; i < 1250; i += 1) {
        fillerIds.push(`00000000000000000000${String(i).padStart(4, '0')}`);
      }
      const manyCollectionIds = [...sortedBudgetDelIds, ...fillerIds, budgetLiveColLastId];
      const deletedOnlyCollectionIds = [...sortedBudgetDelIds, ...fillerIds];
      const notIn400Re = /`collection_id`\s+not\s+in\s*\((?:\s*\?\s*,){399}\s*\?\s*\)/i;
      const collectionJoinDeleteRe =
        /`dataset_collections`\s+as\s+`dc`[\s\S]*?`delete_time`\s+is\s+null/i;
      let maxParams = 0;
      let joinDeleteQueries = 0;
      let sawNotIn400 = false;
      await withOceanBaseQueryInterceptor({
        onQuery: async ({ query, execute }) => {
          maxParams = Math.max(maxParams, query.parameters.length);
          if (notIn400Re.test(query.sql)) {
            sawNotIn400 = true;
          }
          if (collectionJoinDeleteRe.test(query.sql)) {
            joinDeleteQueries += 1;
          }
          return execute();
        },
        run: async () => {
          const hasErrorsDeletedBefore = joinDeleteQueries;
          expect(
            await repo.hasErrors({
              teamId: targetTeamId,
              datasetId: dsBudget400,
              collectionIds: deletedOnlyCollectionIds
            })
          ).toBe(false);
          expect(joinDeleteQueries - hasErrorsDeletedBefore).toBeGreaterThanOrEqual(1);

          const hasErrorsBefore = joinDeleteQueries;
          expect(
            await repo.hasErrors({
              teamId: targetTeamId,
              datasetId: dsBudget400,
              collectionIds: manyCollectionIds
            })
          ).toBe(true);
          expect(joinDeleteQueries - hasErrorsBefore).toBeGreaterThanOrEqual(1);

          const itemPageBefore = joinDeleteQueries;
          const itemRes = await repo.getItemPage({
            scope: {
              teamId: targetTeamId,
              datasetId: dsBudget400,
              collectionIds: manyCollectionIds
            },
            offset: 0,
            limit: 10
          });
          expect(itemRes.total).toBe(1);
          expect(itemRes.items[0]?.collectionId).toBe(budgetLiveColLastId);
          expect(joinDeleteQueries - itemPageBefore).toBeGreaterThanOrEqual(1);

          const colPageBefore = joinDeleteQueries;
          const colRes = await repo.getCollectionPage({
            scope: {
              teamId: targetTeamId,
              datasetId: dsBudget400,
              collectionIds: manyCollectionIds
            },
            offset: 0,
            limit: 10,
            itemLimit: 5
          });
          expect(colRes.total).toBe(1);
          expect(colRes.list[0]?.collection._id).toBe(budgetLiveColLastId);
          expect(joinDeleteQueries - colPageBefore).toBeGreaterThanOrEqual(1);
        }
      });
      expect(sawNotIn400).toBe(false);
      expect(maxParams).toBeLessThanOrEqual(1500);

      // 3b. 构造跨 2 个互斥 colChunk 分片的 QA（140+140）与分块（140+140）交错样本，覆盖归并第 2 批复合游标 SQL 与 EXPLAIN
      const dsMergeQa = createEntityId();
      const mergeQaColA = '0000000000000000000000aa';
      const mergeQaColB = 'feffffffffffffffffffffaa';
      const qaFillerIds = Array.from(
        { length: 720 },
        (_, i) => `10000000000000000000${String(i).padStart(4, '0')}`
      );
      const mergeQaScopeIds = [mergeQaColA, ...qaFillerIds, mergeQaColB];
      const mergeQaRows: Record<string, unknown>[] = [];
      const expectedQaOrder: string[] = [];
      await obDb
        .insertInto(DatasetCollectionTableName)
        .values([
          {
            _id: mergeQaColA,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeQa,
            name: 'MergeQaA',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          },
          {
            _id: mergeQaColB,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeQa,
            name: 'MergeQaB',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          }
        ])
        .execute();
      for (let i = 0; i < 140; i += 1) {
        const idA = `a0000000000000000000${String(i).padStart(4, '0')}`;
        const idB = `b0000000000000000000${String(i).padStart(4, '0')}`;
        mergeQaRows.push(
          {
            _id: idA,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeQa,
            collection_id: mergeQaColA,
            q: `qa-a-${i}`,
            chunk_index: i * 2,
            status: i % 2 === 0 ? 'error' : 'active',
            error_msg: i % 2 === 0 ? `qa-err-${i}` : null,
            create_time: noiseNow,
            update_time: noiseNow
          },
          {
            _id: idB,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeQa,
            collection_id: mergeQaColB,
            q: `qa-b-${i}`,
            chunk_index: i * 2 + 1,
            status: i % 2 === 0 ? 'active' : 'error',
            error_msg: i % 2 === 0 ? null : `qa-err-${i}`,
            create_time: noiseNow,
            update_time: noiseNow
          }
        );
        expectedQaOrder.push(idA, idB);
      }
      await obDb.insertInto(DatasetQaTrainingTableName).values(mergeQaRows).execute();

      const dsMergeChunk = createEntityId();
      const mergeChunkColA = '0000000000000000000000cc';
      const mergeChunkColB = 'feffffffffffffffffffffcc';
      const chunkFillerIds = Array.from(
        { length: 480 },
        (_, i) => `20000000000000000000${String(i).padStart(4, '0')}`
      );
      const mergeChunkScopeIds = [mergeChunkColA, ...chunkFillerIds, mergeChunkColB];
      const mergeChunkRows: Record<string, unknown>[] = [];
      const expectedChunkOrder: string[] = [];
      await obDb
        .insertInto(DatasetCollectionTableName)
        .values([
          {
            _id: mergeChunkColA,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeChunk,
            name: 'MergeChunkA',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          },
          {
            _id: mergeChunkColB,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeChunk,
            name: 'MergeChunkB',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'paused_unpaid',
            training_parse_status: 'completed'
          }
        ])
        .execute();
      const expectedChunkEntries: Array<{ id: string; rank: number; chunkIndex: number }> = [];
      for (let i = 0; i < 140; i += 1) {
        const idA = `c0000000000000000000${String(i).padStart(4, '0')}`;
        const idB = `d0000000000000000000${String(i).padStart(4, '0')}`;
        // 让 colA 首批 64 条落在 imageParse(rank 1)、colB 首批 64 条落在 auto(rank 4)，并掺入真实 rebuildIndexFailed，
        // 迫使 offset=136 同时触发 cursor.modeRank=1 和 cursor.modeRank=4 的顶层 OR 续页 SQL 与 Branch 2 无游标路径。
        const statusA =
          i < 70
            ? DatasetDataIndexStageEnum.imageParse
            : i === 139
              ? DatasetDataIndexStatusEnum.rebuildIndexFailed
              : DatasetDataIndexStageEnum.index;
        const rankA = i < 70 ? 1 : 5;
        const statusB =
          i < 64
            ? DatasetDataIndexStageEnum.auto
            : i === 139
              ? DatasetDataIndexStatusEnum.rebuildIndexFailed
              : DatasetDataIndexStageEnum.index;
        const rankB = i < 64 ? 4 : 5;
        const errA = i === 139 ? null : i % 2 === 0 ? 1 : null;
        const errB = i === 139 ? null : i % 2 === 0 ? null : 1;
        mergeChunkRows.push(
          {
            _id: idA,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeChunk,
            collection_id: mergeChunkColA,
            q: `chunk-a-${i}`,
            chunk_index: i * 2,
            index_status: statusA,
            index_error: errA,
            index_error_msg: errA === 1 ? `chunk-err-${i}` : null,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          },
          {
            _id: idB,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            dataset_id: dsMergeChunk,
            collection_id: mergeChunkColB,
            q: `chunk-b-${i}`,
            chunk_index: i * 2 + 1,
            index_status: statusB,
            index_error: errB,
            index_error_msg: errB === 1 ? `chunk-err-${i}` : null,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          }
        );
        expectedChunkEntries.push(
          { id: idA, rank: rankA, chunkIndex: i * 2 },
          { id: idB, rank: rankB, chunkIndex: i * 2 + 1 }
        );
      }
      expectedChunkOrder.push(
        ...expectedChunkEntries
          .sort((l, r) =>
            l.rank !== r.rank
              ? l.rank - r.rank
              : l.chunkIndex !== r.chunkIndex
                ? l.chunkIndex - r.chunkIndex
                : l.id.localeCompare(r.id)
          )
          .map((e) => e.id)
      );
      await obDb.insertInto(DatasetDataTableName).values(mergeChunkRows).execute();

      // 3c. 补充 > 500 软删/暂停集合及 > 200 有错集合数据集，确保 GROUP BY 第 2 页与大范围零留存覆盖
      const dsManyPaused = createEntityId();
      const manyPausedRows: Record<string, unknown>[] = [];
      for (let i = 0; i < 505; i += 1) {
        manyPausedRows.push({
          _id: createEntityId(),
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyPaused,
          name: `ManyDel ${i}`,
          type: DatasetCollectionTypeEnum.file,
          delete_time: noiseNow
        });
        manyPausedRows.push({
          _id: createEntityId(),
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyPaused,
          name: `ManyPaused ${i}`,
          type: DatasetCollectionTypeEnum.file,
          training_status: 'paused_unpaid',
          training_parse_status: 'active'
        });
      }
      await obDb.insertInto(DatasetCollectionTableName).values(manyPausedRows).execute();

      const dsManyErrorCols = createEntityId();
      const manyErrColRows: Record<string, unknown>[] = [];
      const manyErrQaRows: Record<string, unknown>[] = [];
      const manyErrChunkRows: Record<string, unknown>[] = [];
      for (let i = 0; i < 205; i += 1) {
        const cId = createEntityId();
        manyErrColRows.push({
          _id: cId,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyErrorCols,
          name: `ErrCol ${i}`,
          type: DatasetCollectionTypeEnum.file
        });
        manyErrQaRows.push({
          _id: createEntityId(),
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyErrorCols,
          collection_id: cId,
          q: `qa-err-${i}`,
          chunk_index: i,
          status: 'error',
          error_msg: `qa-err-${i}`,
          create_time: noiseNow,
          update_time: noiseNow
        });
        manyErrChunkRows.push({
          _id: createEntityId(),
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          dataset_id: dsManyErrorCols,
          collection_id: cId,
          q: `err-${i}`,
          chunk_index: i,
          index_status: DatasetDataIndexStageEnum.index,
          index_error: 1,
          indexes_state: DATASET_DATA_INDEXES_STATE.array
        });
      }
      await obDb.insertInto(DatasetCollectionTableName).values(manyErrColRows).execute();
      await obDb.insertInto(DatasetQaTrainingTableName).values(manyErrQaRows).execute();
      await obDb.insertInto(DatasetDataTableName).values(manyErrChunkRows).execute();
      await sql
        .raw(
          `ANALYZE TABLE \`${DatasetCollectionTableName}\`, \`${DatasetQaTrainingTableName}\`, \`${DatasetDataTableName}\`, \`${DatasetDataIndexTableName}\``
        )
        .execute(obDb);

      // 4. 全路径 EXPLAIN 核验（覆盖 hasErrors、单语句 UNION、GROUP BY 第 2 页、QA/分块跨分片归并第 2 批复合游标与 LEFT JOIN 回表）
      const explainCapture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: DatasetTrainingErrorRepoToken
      });
      const captured = await explainCapture.captureNonTx(async () => {
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: targetDatasetId })).toBe(
          true
        );
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsParsePaused })).toBe(true);
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsQaError })).toBe(true);
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsQaPaused })).toBe(true);
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsChunkError })).toBe(true);
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsRebuildFailed })).toBe(
          true
        );
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsChunkPaused })).toBe(true);
        expect(await repo.hasErrors({ teamId: targetTeamId, datasetId: dsManyDeleting })).toBe(
          true
        );
        expect(
          await repo.hasErrors({ teamId: targetTeamId, datasetId: dsManyDeletingChunks })
        ).toBe(true);
        expect(
          await repo.hasErrors({ teamId: targetTeamId, datasetId: dsManyDeletingRebuild })
        ).toBe(true);
        const manyDelItems = await repo.getItemPage({
          scope: { teamId: targetTeamId, datasetId: dsManyDeleting },
          offset: 0,
          limit: 10
        });
        expect(manyDelItems.items.map((item) => item._id).sort()).toEqual(
          [liveQaId, liveChunkId].sort()
        );
        const manyDelCols = await repo.getCollectionPage({
          scope: { teamId: targetTeamId, datasetId: dsManyDeleting },
          offset: 0,
          limit: 10,
          itemLimit: 5
        });
        expect(manyDelCols.total).toBe(1);
        expect(manyDelCols.list[0]?.errorCount).toBe(2);

        const manyPausedPage = await repo.getItemPage({
          scope: { teamId: targetTeamId, datasetId: dsManyPaused },
          offset: 0,
          limit: 2
        });
        expect(manyPausedPage.total).toBe(505);

        const manyPausedColPage = await repo.getCollectionPage({
          scope: { teamId: targetTeamId, datasetId: dsManyPaused },
          offset: 0,
          limit: 2,
          itemLimit: 1
        });
        expect(manyPausedColPage.total).toBe(505);
        expect(manyPausedColPage.list).toHaveLength(2);

        const manyErrColsPage = await repo.getCollectionPage({
          scope: { teamId: targetTeamId, datasetId: dsManyErrorCols },
          offset: 0,
          limit: 2,
          itemLimit: 1
        });
        expect(manyErrColsPage.total).toBe(205);
        expect(manyErrColsPage.list).toHaveLength(2);
        expect(manyErrColsPage.list.every((entry) => entry.errorCount === 2)).toBe(true);

        const qaMergePage = await repo.getItemPage({
          scope: {
            teamId: targetTeamId,
            datasetId: dsMergeQa,
            collectionIds: mergeQaScopeIds
          },
          offset: 130,
          limit: 1
        });
        expect(qaMergePage.total).toBe(280);
        expect(qaMergePage.items.map((item) => item._id)).toEqual([expectedQaOrder[130]]);

        const chunkMergePage = await repo.getItemPage({
          scope: {
            teamId: targetTeamId,
            datasetId: dsMergeChunk,
            collectionIds: mergeChunkScopeIds
          },
          offset: 136,
          limit: 1
        });
        expect(chunkMergePage.total).toBe(280);
        expect(chunkMergePage.items.map((item) => item._id)).toEqual([expectedChunkOrder[136]]);

        // 复用 dsMergeChunk 取 offset=278 触发两片第 3 批 rank=5 重建失败分支复合游标。
        const chunkRebuildMergePage = await repo.getItemPage({
          scope: {
            teamId: targetTeamId,
            datasetId: dsMergeChunk,
            collectionIds: mergeChunkScopeIds
          },
          offset: 278,
          limit: 1
        });
        expect(chunkRebuildMergePage.total).toBe(280);
        expect(chunkRebuildMergePage.items.map((item) => item._id)).toEqual([
          expectedChunkOrder[278]
        ]);
        expect(chunkRebuildMergePage.items[0]?.chunkIndex).toBe(278);
        expect(chunkRebuildMergePage.items[0]?.mode).toBe(TrainingModeEnum.rebuildIndex);

        const itemPage = await repo.getItemPage({
          scope: { teamId: targetTeamId, datasetId: targetDatasetId },
          offset: 0,
          limit: 20
        });
        expect(itemPage.total).toBe(7);
        expect(itemPage.items.some((item) => item.indexes[0]?.text === 'idx fallback')).toBe(true);
        const colPage = await repo.getCollectionPage({
          scope: { teamId: targetTeamId, datasetId: targetDatasetId },
          offset: 0,
          limit: 10,
          itemLimit: 5
        });
        expect(colPage.total).toBe(4);
      });

      const plans = await explainCapture.explainQueries(captured);
      expect(plans.length).toBeGreaterThanOrEqual(30);
      // 显式确认关键分支 SQL 均被真实 SeekDB 执行与 EXPLAIN 覆盖
      expect(
        captured.some((entry) => /left\s+join\s+`dataset_data_indexes`/i.test(entry.sql))
      ).toBe(true);
      expect(
        captured.some(
          (entry) =>
            /union/i.test(entry.sql) && /straight_join\s+`dataset_qa_trainings`/i.test(entry.sql)
        )
      ).toBe(true);
      expect(
        captured.some(
          (entry) => /union/i.test(entry.sql) && /straight_join\s+`dataset_datas`/i.test(entry.sql)
        )
      ).toBe(true);
      // 分别确认 QA 与分块 GROUP BY 第 2 页续页谓词均进入真实 SeekDB 执行与 EXPLAIN。
      expect(
        captured.some(
          (entry) =>
            /union/i.test(entry.sql) &&
            /`dataset_qa_trainings`/i.test(entry.sql) &&
            /group\s+by\s+`t`\.`collection_id`/i.test(entry.sql) &&
            /`qa`\.`collection_id`\s*>\s*\?/i.test(entry.sql)
        )
      ).toBe(true);
      expect(
        captured.some(
          (entry) =>
            /union/i.test(entry.sql) &&
            /`dataset_datas`/i.test(entry.sql) &&
            /group\s+by\s+`t`\.`collection_id`/i.test(entry.sql) &&
            /`dd`\.`collection_id`\s*>\s*\?/i.test(entry.sql)
        )
      ).toBe(true);
      // 显式确认显式失败分支使用 LEFT JOIN（而非 INNER JOIN）保留历史缺失父集合残留语义。
      expect(
        captured.some(
          (entry) =>
            /union/i.test(entry.sql) &&
            /left\s+join\s+`dataset_collections`\s+as\s+`dc`/i.test(entry.sql)
        )
      ).toBe(true);
      expect(
        captured.every((entry) => !/inner\s+join\s+`dataset_collections`/i.test(entry.sql))
      ).toBe(true);
      // 显式确认 QA 与分块归并均触发第 2 批复合游标 SQL（含 cursor.modeRank ∈ {1,4} 顶层 OR 续页、rank=5 重建失败 3 分支游标与 parse 第 2 页 afterId）。
      const qaCursorRe =
        /COALESCE\(`qa`\.`chunk_index`,\s*0\)\s*>\s*\?\s*OR\s*\(COALESCE\(`qa`\.`chunk_index`,\s*0\)\s*=\s*\?\s*AND\s*`qa`\.`_id`\s*>\s*\?\)/i;
      const chunkCursorRe =
        /COALESCE\(`dd`\.`chunk_index`,\s*0\)\s*>\s*\?\s*OR\s*\(COALESCE\(`dd`\.`chunk_index`,\s*0\)\s*=\s*\?\s*AND\s*`dd`\.`_id`\s*>\s*\?\)/i;
      const chunkCursorGlobalRe = new RegExp(chunkCursorRe.source, 'gi');
      const chunkRankOrCursorRe =
        /`dd`\.`index_status`\s+IN\s*\([\s\S]*?CAST\(`dd`\.`index_status`\s+AS\s+BINARY\)\s+IN\s*\([\s\S]*?\)\s*\)\s+OR\s+\(\(`dd`\.`index_status`\s+IN\s*\([\s\S]*?COALESCE\(`dd`\.`chunk_index`,\s*0\)\s*>\s*\?/i;
      const parsePage2Re =
        /from\s+`dataset_collections`[\s\S]*?`_id`\s*>\s*\?[\s\S]*?order\s+by\s+`_id`\s+asc\s+limit\s+\?/i;
      expect(captured.some((entry) => qaCursorRe.test(entry.sql))).toBe(true);
      expect(captured.some((entry) => chunkCursorRe.test(entry.sql))).toBe(true);
      expect(
        captured.filter((entry) => chunkRankOrCursorRe.test(entry.sql)).length
      ).toBeGreaterThanOrEqual(2);
      expect(
        captured.filter(
          (entry) =>
            /union/i.test(entry.sql) &&
            /`dataset_datas`/i.test(entry.sql) &&
            (entry.sql.match(chunkCursorGlobalRe) ?? []).length === 3
        ).length
      ).toBeGreaterThanOrEqual(2);
      expect(captured.some((entry) => parsePage2Re.test(entry.sql))).toBe(true);
      expect(Math.max(...captured.map((entry) => entry.parameters.length))).toBeLessThanOrEqual(
        1500
      );

      const expectedIndexRe =
        /TABLE GET|PRIMARY|range_key\(\[dataset_data_indexes\.dataset_data_id\]|fg_dc_del_ds|fg_dc_pending_delete|fg_dc_team_ds_train|fg_dqt_scope_status_chunk_id|fg_dd_team_ds_status_col|fg_dd_scope_status_err_id|fg_dd_scope_chunk_id|fg_dd_ds_col_id|fg_dd_team_ds_id/i;
      for (const entry of plans) {
        expect(entry.plan, `${entry.sql}\n${entry.plan}`).not.toMatch(/TABLE FULL SCAN/i);
        expect(
          expectedIndexRe.test(entry.plan),
          `Query should hit expected index:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }
    }, 120_000);

    it('keeps per-query rows and params bounded across 1,501 deleting and 1,501 paused collections without unbounded IN lists', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const now = new Date('2026-12-01T10:00:00.000Z');

      for (let batchStart = 0; batchStart < 1501; batchStart += 500) {
        const batchEnd = Math.min(1501, batchStart + 500);
        const rows: Record<string, unknown>[] = [];
        for (let i = batchStart; i < batchEnd; i += 1) {
          rows.push(
            {
              _id: `30000000000000000000${String(i).padStart(4, '0')}`,
              team_id: teamId,
              tmb_id: tmbId,
              dataset_id: datasetId,
              name: `Del1501-${i}`,
              type: DatasetCollectionTypeEnum.file,
              delete_time: now
            },
            {
              _id: `40000000000000000000${String(i).padStart(4, '0')}`,
              team_id: teamId,
              tmb_id: tmbId,
              dataset_id: datasetId,
              name: `Paused1501-${i}`,
              type: DatasetCollectionTypeEnum.file,
              training_status: 'paused_unpaid',
              training_parse_status: 'active'
            }
          );
        }
        await obDb.insertInto(DatasetCollectionTableName).values(rows).execute();
      }

      let maxParams = 0;
      let maxRowsReturned = 0;
      await withOceanBaseQueryInterceptor({
        onQuery: async ({ query, execute }) => {
          maxParams = Math.max(maxParams, query.parameters.length);
          const result = await execute();
          maxRowsReturned = Math.max(maxRowsReturned, result.rows.length);
          return result;
        },
        run: async () => {
          expect(await repo.hasErrors({ teamId, datasetId })).toBe(true);
          const itemPage = await repo.getItemPage({
            scope: { teamId, datasetId },
            offset: 0,
            limit: 1
          });
          expect(itemPage.total).toBe(1501);
          expect(itemPage.items).toHaveLength(1);
          const colPage = await repo.getCollectionPage({
            scope: { teamId, datasetId },
            offset: 0,
            limit: 1,
            itemLimit: 1
          });
          expect(colPage.total).toBe(1501);
          expect(colPage.list).toHaveLength(1);
        }
      });
      // 无 collectionIds 时绝不累积或下发 1,501 个删除/暂停集合 ID 列表；单次返回受批大小严格有界。
      expect(maxParams).toBeLessThanOrEqual(80);
      expect(maxRowsReturned).toBeLessThanOrEqual(200);
    }, 120_000);

    it('never duplicates or double-counts a paused task edited from error to pending mid-read', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();

      const cases = [
        {
          name: 'QA paused A(error)->active alongside B(active)',
          setup: async () => {
            const colId = createEntityId();
            const idA = '500000000000000000000001';
            const idB = '500000000000000000000002';
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'PausedQaConcurrent.md',
              trainingStatus: 'paused_unpaid',
              trainingParseStatus: 'completed'
            });
            await insertQa({
              _id: idA,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 0,
              status: 'error',
              errorMsg: 'qa err A'
            });
            await insertQa({
              _id: idB,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 1,
              status: 'active'
            });
            return { colId, idA, idB };
          },
          isCountOrGroupQuery: (s: string) =>
            /union/i.test(s) && /`dataset_qa_trainings`/i.test(s) && /count\(\*\)/i.test(s),
          isSummaryQuery: (s: string) =>
            /union/i.test(s) &&
            /`dataset_qa_trainings`/i.test(s) &&
            /order\s+by\s+coalesce\(`t`\.`chunk_index`/i.test(s),
          clearError: async (idA: string) => {
            await obDb
              .updateTable(DatasetQaTrainingTableName)
              .set({ status: 'active', error_msg: null })
              .where('_id', '=', idA)
              .execute();
          }
        },
        {
          name: 'Chunk paused A(error)->pending alongside B(pending)',
          setup: async () => {
            const colId = createEntityId();
            const idA = '600000000000000000000001';
            const idB = '600000000000000000000002';
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'PausedChunkConcurrent.txt',
              trainingStatus: 'paused_unpaid',
              trainingParseStatus: 'completed'
            });
            await insertChunk({
              _id: idA,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 0,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'chunk err A',
              indexes: []
            });
            await insertChunk({
              _id: idB,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 1,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexes: []
            });
            return { colId, idA, idB };
          },
          isCountOrGroupQuery: (s: string) =>
            /union/i.test(s) && /`dataset_datas`/i.test(s) && /sum\(case|count\(\*\)/i.test(s),
          isSummaryQuery: (s: string) =>
            /union/i.test(s) &&
            /`dataset_datas`/i.test(s) &&
            /order\s+by\s+`t`\.`mode_rank`/i.test(s),
          clearError: async (idA: string) => {
            await obDb
              .updateTable(DatasetDataTableName)
              .set({ index_error: 0, index_error_msg: null })
              .where('_id', '=', idA)
              .execute();
          }
        },
        {
          name: 'Chunk paused cross-rank A(imageParse error)->auto/index alongside B(index pending)',
          setup: async () => {
            const colId = createEntityId();
            const idA = '700000000000000000000001';
            const idB = '700000000000000000000002';
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'PausedChunkCrossRank.txt',
              trainingStatus: 'paused_unpaid',
              trainingParseStatus: 'completed'
            });
            await insertChunk({
              _id: idA,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 0,
              indexStatus: DatasetDataIndexStageEnum.imageParse,
              indexError: true,
              indexErrorMsg: 'imageParse err A',
              indexes: []
            });
            await insertChunk({
              _id: idB,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              chunkIndex: 1,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexes: []
            });
            return { colId, idA, idB };
          },
          isCountOrGroupQuery: (s: string) =>
            /union/i.test(s) && /`dataset_datas`/i.test(s) && /sum\(case|count\(\*\)/i.test(s),
          isSummaryQuery: (s: string) =>
            /union/i.test(s) &&
            /`dataset_datas`/i.test(s) &&
            /order\s+by\s+`t`\.`mode_rank`/i.test(s),
          clearError: async (idA: string) => {
            await obDb
              .updateTable(DatasetDataTableName)
              .set({
                index_status: DatasetDataIndexStageEnum.auto,
                index_error: 0,
                index_error_msg: null
              })
              .where('_id', '=', idA)
              .execute();
          }
        }
      ];

      for (const testCase of cases) {
        // 1. 计数/分组后、摘要前清错；2. 摘要后、回表前清错：12 种组合均须严格返回 [A, B]，total/errorCount=2。
        for (const phase of ['after_count', 'after_summary'] as const) {
          for (const entry of ['item', 'collection'] as const) {
            await ctx.clearAll();
            const { idA, idB } = await testCase.setup();
            let injected = false;
            await withOceanBaseQueryInterceptor({
              onQuery: async ({ query, execute }) => {
                const res = await execute();
                const hit =
                  phase === 'after_count'
                    ? testCase.isCountOrGroupQuery(query.sql)
                    : testCase.isSummaryQuery(query.sql);
                if (!injected && hit) {
                  injected = true;
                  await testCase.clearError(idA);
                }
                return res;
              },
              run: async () => {
                if (entry === 'item') {
                  const res = await repo.getItemPage({
                    scope: { teamId, datasetId },
                    offset: 0,
                    limit: 2
                  });
                  expect(res.total, `${testCase.name} (${phase}/${entry})`).toBe(2);
                  expect(
                    res.items.map((item) => item._id),
                    `${testCase.name} (${phase}/${entry})`
                  ).toEqual([idA, idB]);
                  if (phase === 'after_summary') {
                    expect(res.items[0]?.pausedStatus).toBe('paused_unpaid');
                    expect(res.items[0]?.errorMsg).toBeUndefined();
                  }
                } else {
                  const res = await repo.getCollectionPage({
                    scope: { teamId, datasetId },
                    offset: 0,
                    limit: 10,
                    itemLimit: 2
                  });
                  expect(res.total, `${testCase.name} (${phase}/${entry})`).toBe(1);
                  expect(res.list[0]?.errorCount, `${testCase.name} (${phase}/${entry})`).toBe(2);
                  expect(
                    res.list[0]?.items.map((item) => item._id),
                    `${testCase.name} (${phase}/${entry})`
                  ).toEqual([idA, idB]);
                  expect(res.list[0]?.items[0]?.pausedStatus).toBe('paused_unpaid');
                  expect(res.list[0]?.items[0]?.errorMsg).toBeUndefined();
                }
              }
            });
            expect(injected, `${testCase.name} (${phase}/${entry})`).toBe(true);
          }
        }
      }
    }, 120_000);

    it('pushes down counting, grouping, and paging so 1,501 failures with limit=1 never load all rows', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const colErr = createEntityId();
      const colPaused = createEntityId();

      await insertCollection({ _id: colErr, teamId, tmbId, datasetId, name: '1501 Errors' });
      await insertCollection({
        _id: colPaused,
        teamId,
        tmbId,
        datasetId,
        name: '1501 Paused',
        trainingStatus: 'paused_unpaid',
        trainingParseStatus: 'completed'
      });

      const failedChunkIds: string[] = [];
      for (let batchStart = 0; batchStart < 1501; batchStart += 500) {
        const batchRows: Record<string, unknown>[] = [];
        const batchEnd = Math.min(1501, batchStart + 500);
        for (let i = batchStart; i < batchEnd; i += 1) {
          const chunkId = `00000000000000000000${String(i).padStart(4, '0')}`;
          failedChunkIds.push(chunkId);
          batchRows.push({
            _id: chunkId,
            team_id: teamId,
            tmb_id: tmbId,
            dataset_id: datasetId,
            collection_id: colErr,
            q: `err-chunk-${i}`,
            chunk_index: i,
            index_status: DatasetDataIndexStageEnum.index,
            index_error: 1,
            index_error_msg: `err-${i}`,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          });
        }
        await obDb.insertInto(DatasetDataTableName).values(batchRows).execute();
      }
      for (let batchStart = 0; batchStart < 1501; batchStart += 500) {
        const batchRows: Record<string, unknown>[] = [];
        const batchEnd = Math.min(1501, batchStart + 500);
        for (let i = batchStart; i < batchEnd; i += 1) {
          batchRows.push({
            _id: `10000000000000000000${String(i).padStart(4, '0')}`,
            team_id: teamId,
            tmb_id: tmbId,
            dataset_id: datasetId,
            collection_id: colPaused,
            q: `paused-chunk-${i}`,
            chunk_index: i,
            index_status: DatasetDataIndexStageEnum.index,
            index_error: null,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          });
        }
        await obDb.insertInto(DatasetDataTableName).values(batchRows).execute();
      }

      let maxRowsReturned = 0;
      await withOceanBaseQueryInterceptor({
        onQuery: async ({ execute }) => {
          const result = await execute();
          maxRowsReturned = Math.max(maxRowsReturned, result.rows.length);
          return result;
        },
        run: async () => {
          const errItemPage = await repo.getItemPage({
            scope: { teamId, datasetId, collectionId: colErr },
            offset: 0,
            limit: 1
          });
          expect(errItemPage.total).toBe(1501);
          expect(errItemPage.items.map((item) => item._id)).toEqual([failedChunkIds[0]]);

          const errItemLastPage = await repo.getItemPage({
            scope: { teamId, datasetId, collectionId: colErr },
            offset: 1499,
            limit: 1
          });
          expect(errItemLastPage.total).toBe(1501);
          expect(errItemLastPage.items.map((item) => item._id)).toEqual([failedChunkIds[1499]]);

          const errColPage = await repo.getCollectionPage({
            scope: { teamId, datasetId, collectionId: colErr },
            offset: 0,
            limit: 1,
            itemLimit: 1
          });
          expect(errColPage.total).toBe(1);
          expect(errColPage.list[0]?.errorCount).toBe(1501);
          expect(errColPage.list[0]?.items.map((item) => item._id)).toEqual([failedChunkIds[0]]);

          const pausedItemPage = await repo.getItemPage({
            scope: { teamId, datasetId, collectionId: colPaused },
            offset: 0,
            limit: 1
          });
          expect(pausedItemPage.total).toBe(1501);
          expect(pausedItemPage.items).toHaveLength(1);
          expect(pausedItemPage.items[0]?.pausedStatus).toBe('paused_unpaid');
        }
      });
      expect(maxRowsReturned).toBeLessThanOrEqual(2);
    }, 120_000);

    it('reads chunk body and fallback child indexes from one LEFT JOIN snapshot across concurrent updateContentAndIndexes commits', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const collectionId = createEntityId();

      const seedScenario = async (draftIndexesSql: unknown) => {
        await ctx.clearAll();
        await insertCollection({ _id: collectionId, teamId, tmbId, datasetId, name: 'Atomic.txt' });
        const chunkId = createEntityId();
        await obDb
          .insertInto(DatasetDataTableName)
          .values({
            _id: chunkId,
            team_id: teamId,
            tmb_id: tmbId,
            dataset_id: datasetId,
            collection_id: collectionId,
            q: 'body-A',
            a: 'answer-A',
            chunk_index: 0,
            index_status: DatasetDataIndexStageEnum.index,
            index_error: 1,
            index_error_msg: 'old error',
            draft_indexes: draftIndexesSql,
            indexes_state: DATASET_DATA_INDEXES_STATE.array
          })
          .execute();
        await obDb
          .insertInto(DatasetDataIndexTableName)
          .values({
            dataset_data_id: chunkId,
            seq: 0,
            team_id: teamId,
            dataset_id: datasetId,
            collection_id: collectionId,
            index_type: 'custom',
            vector_id: Buffer.from('vec-A', 'utf8'),
            index_text: 'index-A'
          })
          .execute();
        return chunkId;
      };

      const simulateUpdateContentAndIndexes = async (chunkId: string) => {
        await obDb.transaction().execute(async (trx) => {
          await trx
            .updateTable(DatasetDataTableName)
            .set({
              q: 'body-B',
              index_status: null,
              index_error: null,
              index_error_msg: null,
              draft_indexes: null,
              indexes_state: DATASET_DATA_INDEXES_STATE.array
            })
            .where('_id', '=', chunkId)
            .execute();
          await trx
            .updateTable(DatasetDataIndexTableName)
            .set({ index_text: 'index-B', vector_id: Buffer.from('vec-B', 'utf8') })
            .where('dataset_data_id', '=', chunkId)
            .execute();
        });
      };

      // 1. JSON null draft_indexes 经单条 LEFT JOIN 正常回退子索引
      const jsonNullChunkId = await seedScenario(sqlOceanBaseJson(null));
      const jsonNullPage = await repo.getItemPage({
        scope: { teamId, datasetId },
        offset: 0,
        limit: 10
      });
      expect(jsonNullPage.items.find((i) => i._id === jsonNullChunkId)?.indexes).toEqual([
        { type: 'custom', text: 'index-A' }
      ]);

      // 2. 在 LEFT JOIN 回表前提交更新：旧异常已恢复，明细和集合预览均不得返回混搭结果
      for (const mode of ['item', 'collection'] as const) {
        const chunkId = await seedScenario(null);
        let injected = false;
        let sawLeftJoin = false;
        await withOceanBaseQueryInterceptor({
          onQuery: async ({ query, execute }) => {
            if (!injected && /left\s+join\s+`dataset_data_indexes`/i.test(query.sql)) {
              sawLeftJoin = true;
              injected = true;
              await simulateUpdateContentAndIndexes(chunkId);
            }
            return execute();
          },
          run: async () => {
            if (mode === 'item') {
              const res = await repo.getItemPage({
                scope: { teamId, datasetId },
                offset: 0,
                limit: 10
              });
              expect(res.items).toEqual([]);
            } else {
              const res = await repo.getCollectionPage({
                scope: { teamId, datasetId },
                offset: 0,
                limit: 10,
                itemLimit: 5
              });
              expect(res.list).toEqual([]);
            }
          }
        });
        expect(sawLeftJoin).toBe(true);
      }

      // 3. 在 LEFT JOIN 回表后提交更新：返回结果必须严格是 body-A + index-A + old error（绝不出现 body-A + index-B）
      const afterChunkId = await seedScenario(null);
      let injectedAfter = false;
      await withOceanBaseQueryInterceptor({
        onQuery: async ({ query, execute }) => {
          const result = await execute();
          if (!injectedAfter && /left\s+join\s+`dataset_data_indexes`/i.test(query.sql)) {
            injectedAfter = true;
            await simulateUpdateContentAndIndexes(afterChunkId);
          }
          return result;
        },
        run: async () => {
          const res = await repo.getItemPage({
            scope: { teamId, datasetId },
            offset: 0,
            limit: 10
          });
          expect(res.items).toHaveLength(1);
          expect(res.items[0]).toMatchObject({
            _id: afterChunkId,
            q: 'body-A',
            errorMsg: 'old error',
            indexes: [{ type: 'custom', text: 'index-A' }]
          });
        }
      });
      expect(injectedAfter).toBe(true);
    }, 120_000);

    it('re-verifies parse, QA, and chunk eligibility during hydration so concurrently recovered items are omitted', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(DatasetTrainingErrorRepoToken);
      const obDb = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();

      const cases: Array<{
        name: string;
        setup: () => Promise<{ colId: string; itemId: string }>;
        isSummaryQuery: (sqlText: string) => boolean;
        recover: (ids: { colId: string; itemId: string }) => Promise<void>;
        expectAfter: 'omitted' | 'paused';
      }> = [
        {
          name: 'parse recovered to completed',
          setup: async () => {
            const colId = createEntityId();
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'ParseRecover.pdf',
              trainingStatus: 'active',
              trainingParseStatus: 'error',
              trainingParseErrorMsg: 'temp parse err'
            });
            return { colId, itemId: colId };
          },
          isSummaryQuery: (s) =>
            /select\s+`_id`\s+from\s+`dataset_collections`/i.test(s) && /limit\s+\?/i.test(s),
          recover: async ({ colId }) => {
            await obDb
              .updateTable(DatasetCollectionTableName)
              .set({ training_parse_status: 'completed' })
              .where('_id', '=', colId)
              .execute();
          },
          expectAfter: 'omitted'
        },
        {
          name: 'QA recovered to active',
          setup: async () => {
            const colId = createEntityId();
            const itemId = createEntityId();
            await insertCollection({ _id: colId, teamId, tmbId, datasetId, name: 'QaRecover.md' });
            await insertQa({
              _id: itemId,
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              status: 'error',
              errorMsg: 'temp qa err'
            });
            return { colId, itemId };
          },
          isSummaryQuery: (s) =>
            /union/i.test(s) &&
            /`dataset_qa_trainings`/i.test(s) &&
            /order\s+by\s+coalesce\(`t`\.`chunk_index`/i.test(s),
          recover: async ({ itemId }) => {
            await obDb
              .updateTable(DatasetQaTrainingTableName)
              .set({ status: 'active', error_msg: null })
              .where('_id', '=', itemId)
              .execute();
          },
          expectAfter: 'omitted'
        },
        {
          name: 'chunk error cleared on active collection',
          setup: async () => {
            const colId = createEntityId();
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'ChunkRecover.txt'
            });
            const itemId = await insertChunk({
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'temp chunk err',
              indexes: []
            });
            return { colId, itemId };
          },
          isSummaryQuery: (s) =>
            /union/i.test(s) &&
            /`dataset_datas`/i.test(s) &&
            /order\s+by\s+`t`\.`mode_rank`/i.test(s),
          recover: async ({ itemId }) => {
            await obDb
              .updateTable(DatasetDataTableName)
              .set({ index_error: 0, index_error_msg: null })
              .where('_id', '=', itemId)
              .execute();
          },
          expectAfter: 'omitted'
        },
        {
          name: 'chunk status cleared (never emits mode=unknown)',
          setup: async () => {
            const colId = createEntityId();
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'ChunkDone.txt'
            });
            const itemId = await insertChunk({
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'temp chunk err',
              indexes: []
            });
            return { colId, itemId };
          },
          isSummaryQuery: (s) =>
            /union/i.test(s) &&
            /`dataset_datas`/i.test(s) &&
            /order\s+by\s+`t`\.`mode_rank`/i.test(s),
          recover: async ({ itemId }) => {
            await obDb
              .updateTable(DatasetDataTableName)
              .set({ index_status: null, index_error: null, index_error_msg: null })
              .where('_id', '=', itemId)
              .execute();
          },
          expectAfter: 'omitted'
        },
        {
          name: 'chunk error cleared on paused collection transitions to pausedStatus',
          setup: async () => {
            const colId = createEntityId();
            await insertCollection({
              _id: colId,
              teamId,
              tmbId,
              datasetId,
              name: 'ChunkPaused.txt',
              trainingStatus: 'paused_unpaid',
              trainingParseStatus: 'completed'
            });
            const itemId = await insertChunk({
              teamId,
              tmbId,
              datasetId,
              collectionId: colId,
              indexStatus: DatasetDataIndexStageEnum.index,
              indexError: true,
              indexErrorMsg: 'stale err',
              indexes: []
            });
            return { colId, itemId };
          },
          isSummaryQuery: (s) =>
            /union/i.test(s) &&
            /`dataset_datas`/i.test(s) &&
            /order\s+by\s+`t`\.`mode_rank`/i.test(s),
          recover: async ({ itemId }) => {
            await obDb
              .updateTable(DatasetDataTableName)
              .set({ index_error: 0, index_error_msg: null })
              .where('_id', '=', itemId)
              .execute();
          },
          expectAfter: 'paused'
        }
      ];

      for (const testCase of cases) {
        for (const entry of ['item', 'collection'] as const) {
          await ctx.clearAll();
          const ids = await testCase.setup();
          let injected = false;
          await withOceanBaseQueryInterceptor({
            onQuery: async ({ query, execute }) => {
              const result = await execute();
              if (!injected && testCase.isSummaryQuery(query.sql)) {
                injected = true;
                await testCase.recover(ids);
              }
              return result;
            },
            run: async () => {
              if (entry === 'item') {
                const res = await repo.getItemPage({
                  scope: { teamId, datasetId },
                  offset: 0,
                  limit: 10
                });
                if (testCase.expectAfter === 'omitted') {
                  expect(res.items, `${testCase.name} (${entry})`).toEqual([]);
                } else {
                  expect(res.items, `${testCase.name} (${entry})`).toHaveLength(1);
                  expect(res.items[0]?.pausedStatus).toBe('paused_unpaid');
                  expect(res.items[0]?.errorMsg).toBeUndefined();
                }
              } else {
                const res = await repo.getCollectionPage({
                  scope: { teamId, datasetId },
                  offset: 0,
                  limit: 10,
                  itemLimit: 5
                });
                if (testCase.expectAfter === 'omitted') {
                  expect(res.list, `${testCase.name} (${entry})`).toEqual([]);
                } else {
                  expect(res.list[0]?.items, `${testCase.name} (${entry})`).toHaveLength(1);
                  expect(res.list[0]?.items[0]?.pausedStatus).toBe('paused_unpaid');
                  expect(res.list[0]?.items[0]?.errorMsg).toBeUndefined();
                }
              }
            }
          });
          expect(injected, `${testCase.name} (${entry}) did not intercept summary query`).toBe(
            true
          );
        }
      }
    }, 120_000);
  }
);

describe.each(evaluationRecoveryBackends)(
  'CQRS EvaluationRecoveryRepository dual-engine contract ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    const insertApp = (params: { _id: string; teamId: string; deleteTime?: Date | null }) =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.apps,
              row: {
                _id: new Types.ObjectId(params._id),
                teamId: new Types.ObjectId(params.teamId),
                ...(params.deleteTime !== undefined ? { deleteTime: params.deleteTime } : {})
              }
            }
          : {
              table: AppTableName,
              row: {
                _id: params._id,
                team_id: params.teamId,
                tmb_id: createEntityId(),
                type: 'simple',
                delete_time: params.deleteTime ?? null
              }
            }
      );

    const insertEval = (params: {
      _id: string;
      teamId: string;
      appId: string;
      finishTime?: Date | null;
      errorMessage?: string | null;
    }) =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.evals,
              row: {
                _id: new Types.ObjectId(params._id),
                teamId: new Types.ObjectId(params.teamId),
                appId: new Types.ObjectId(params.appId),
                ...(params.finishTime !== undefined ? { finishTime: params.finishTime } : {}),
                ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {})
              }
            }
          : {
              table: EvaluationTableName,
              row: {
                _id: params._id,
                team_id: params.teamId,
                tmb_id: createEntityId(),
                app_id: params.appId,
                usage_id: createEntityId(),
                name: 'eval-name',
                create_time: new Date('2026-12-01T00:00:00.000Z'),
                finish_time: params.finishTime ?? null,
                error_message: sqlOceanBaseNullableUtf8Bin(params.errorMessage)
              }
            }
      );

    const insertEvalItem = (params: { evalId: string; status: number; retry: number }) =>
      ctx.insertRawRow(
        ctx.dialect === 'mongo'
          ? {
              table: DAL_MONGO_COLLECTION_NAMES.evalItems,
              row: {
                _id: new Types.ObjectId(),
                evalId: new Types.ObjectId(params.evalId),
                status: params.status,
                retry: params.retry
              }
            }
          : {
              table: EvalItemTableName,
              row: {
                _id: createEntityId(),
                eval_id: params.evalId,
                question: 'q',
                expected_response: 'a',
                status: params.status,
                retry: params.retry
              }
            }
      );

    it('recovers unfinished evaluations, retried finished evaluations, and paused candidates while enforcing team/app/PAD SPACE semantics', async () => {
      const repo = injectRepo(EvaluationRecoveryRepoToken);
      const teamA = createEntityId();
      const teamB = createEntityId();
      const appA = createEntityId();
      const appDeleted = createEntityId();
      const appB = createEntityId();
      const pausedError = 'paused\\quota error';

      const evalRunnable = createEntityId();
      const evalEmptyErr = createEntityId();
      const evalSpaceOnlyErr = createEntityId();
      const evalPausedTeamA = createEntityId();
      const evalPausedTrailing = createEntityId();
      const evalPausedTeamB = createEntityId();
      const evalDeletedApp = createEntityId();
      const evalCrossTeamApp = createEntityId();

      await Promise.all([
        insertApp({ _id: appA, teamId: teamA }),
        insertApp({
          _id: appDeleted,
          teamId: teamA,
          deleteTime: new Date('2026-12-01T00:00:00.000Z')
        }),
        insertApp({ _id: appB, teamId: teamB })
      ]);

      await Promise.all([
        insertEval({ _id: evalRunnable, teamId: teamA, appId: appA }),
        insertEval({ _id: evalEmptyErr, teamId: teamA, appId: appA, errorMessage: '' }),
        insertEval({ _id: evalSpaceOnlyErr, teamId: teamA, appId: appA, errorMessage: ' ' }),
        insertEval({ _id: evalPausedTeamA, teamId: teamA, appId: appA, errorMessage: pausedError }),
        insertEval({
          _id: evalPausedTrailing,
          teamId: teamA,
          appId: appA,
          errorMessage: `${pausedError} `
        }),
        insertEval({ _id: evalPausedTeamB, teamId: teamB, appId: appB, errorMessage: pausedError }),
        insertEval({ _id: evalDeletedApp, teamId: teamA, appId: appDeleted }),
        insertEval({ _id: evalCrossTeamApp, teamId: teamA, appId: appB })
      ]);
      await insertEvalItem({
        evalId: evalRunnable,
        status: EvaluationStatusEnum.evaluating,
        retry: 0
      });

      expect((await Array.fromAsync(repo.iterateRunnableIds())).sort()).toEqual(
        [evalRunnable, evalEmptyErr].sort()
      );

      // 完成态排除，直到有 retry > 0 的 queuing/evaluating 子项
      const evalFinishedNoRetry = createEntityId();
      const evalFinishedWithRetry = createEntityId();
      await insertEval({
        _id: evalFinishedNoRetry,
        teamId: teamA,
        appId: appA,
        finishTime: new Date('2026-12-02T00:00:00.000Z')
      });
      await insertEval({
        _id: evalFinishedWithRetry,
        teamId: teamA,
        appId: appA,
        finishTime: new Date('2026-12-02T00:00:00.000Z')
      });
      await insertEvalItem({
        evalId: evalFinishedNoRetry,
        status: EvaluationStatusEnum.queuing,
        retry: 0
      });
      await insertEvalItem({
        evalId: evalFinishedWithRetry,
        status: EvaluationStatusEnum.queuing,
        retry: 1
      });

      expect((await Array.fromAsync(repo.iterateRunnableIds())).sort()).toEqual(
        [evalRunnable, evalEmptyErr, evalFinishedWithRetry].sort()
      );

      const allCandidates = await Array.fromAsync(repo.iterateRecoveryCandidates({ pausedError }));
      expect(allCandidates.map((row) => row._id).sort()).toEqual(
        [evalRunnable, evalEmptyErr, evalFinishedWithRetry, evalPausedTeamA, evalPausedTeamB].sort()
      );

      const teamACandidates = await Array.fromAsync(
        repo.iterateRecoveryCandidates({ pausedError, teamId: teamA.toUpperCase() })
      );
      expect(teamACandidates).toEqual([
        { _id: evalPausedTeamA, teamId: teamA, errorMessage: pausedError }
      ]);

      await expect(
        Array.fromAsync(repo.iterateRecoveryCandidates({ pausedError, teamId: 'not-an-id' }))
      ).rejects.toThrow(/ObjectId|EntityId|24|hex/i);
    });

    it('paginates >100 evaluations, honors NO_BACKSLASH_ESCAPES, and checks SeekDB EXPLAIN plans', async () => {
      if (backend.name !== 'oceanbase') return;

      const repo = injectRepo(EvaluationRecoveryRepoToken);
      const obDb = getOceanBaseExecutor();
      const targetTeamId = createEntityId();
      const targetAppId = createEntityId();
      const pausedError = 'paused\\bs "q" %_!';

      // 1. NO_BACKSLASH_ESCAPES 会话读写闭环（同时覆盖 teamId 分支与无 teamId 全局 hydrateQuery 分支）
      const originalSqlModeRes = await sql<{
        mode: string;
      }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
      const originalSqlMode = originalSqlModeRes.rows[0]?.mode ?? '';
      try {
        await sql
          .raw(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`)
          .execute(obDb);
        await insertApp({ _id: targetAppId, teamId: targetTeamId });
        const nsEvalId = createEntityId();
        await insertEval({
          _id: nsEvalId,
          teamId: targetTeamId,
          appId: targetAppId,
          errorMessage: pausedError
        });
        const teamRows = await Array.fromAsync(
          repo.iterateRecoveryCandidates({ pausedError, teamId: targetTeamId })
        );
        expect(teamRows).toEqual([
          { _id: nsEvalId, teamId: targetTeamId, errorMessage: pausedError }
        ]);
        const globalRows = await Array.fromAsync(repo.iterateRecoveryCandidates({ pausedError }));
        expect(globalRows).toEqual([
          { _id: nsEvalId, teamId: targetTeamId, errorMessage: pausedError }
        ]);
        const verifyMode = await sql<{
          mode: string;
        }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
        expect(verifyMode.rows[0]?.mode).toContain('NO_BACKSLASH_ESCAPES');
      } finally {
        await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(obDb);
      }

      // 2. 写入 > 105 条噪声与目标评测以覆盖第 2 页键集游标分支（批量多行 INSERT 提速）
      await ctx.clearAll();
      const noiseTmbId = createEntityId();
      const evalCreateTime = new Date('2026-12-01T00:00:00.000Z');
      const evalApps: Record<string, unknown>[] = [
        {
          _id: targetAppId,
          team_id: targetTeamId,
          tmb_id: noiseTmbId,
          type: 'simple',
          delete_time: null
        }
      ];
      const evalRows: Record<string, unknown>[] = [];
      const evalItemRows: Record<string, unknown>[] = [];
      const expectedTargetPausedIds: string[] = [];
      for (let i = 0; i < 110; i += 1) {
        const evalId = createEntityId();
        expectedTargetPausedIds.push(evalId);
        evalRows.push({
          _id: evalId,
          team_id: targetTeamId,
          tmb_id: noiseTmbId,
          app_id: targetAppId,
          usage_id: createEntityId(),
          name: `eval-${i}`,
          create_time: evalCreateTime,
          finish_time: i % 2 === 0 ? evalCreateTime : null,
          error_message: 'quota'
        });
        if (i % 2 === 0) {
          evalItemRows.push({
            _id: createEntityId(),
            eval_id: evalId,
            question: 'q',
            expected_response: 'a',
            status: EvaluationStatusEnum.queuing,
            retry: 1
          });
        }
      }
      for (let i = 0; i < 110; i += 1) {
        const otherTeam = createEntityId();
        const otherApp = createEntityId();
        const otherEvalId = createEntityId();
        evalApps.push({
          _id: otherApp,
          team_id: otherTeam,
          tmb_id: noiseTmbId,
          type: 'simple',
          delete_time: null
        });
        evalRows.push({
          _id: otherEvalId,
          team_id: otherTeam,
          tmb_id: noiseTmbId,
          app_id: otherApp,
          usage_id: createEntityId(),
          name: `other-eval-${i}`,
          create_time: evalCreateTime,
          finish_time: i === 0 ? evalCreateTime : null,
          error_message: i < 105 ? null : 'other-err'
        });
        if (i === 0) {
          evalItemRows.push({
            _id: createEntityId(),
            eval_id: otherEvalId,
            question: 'q',
            expected_response: 'a',
            status: EvaluationStatusEnum.queuing,
            retry: 1
          });
        }
      }
      await obDb.insertInto(AppTableName).values(evalApps).execute();
      await obDb.insertInto(EvaluationTableName).values(evalRows).execute();
      await obDb.insertInto(EvalItemTableName).values(evalItemRows).execute();

      await sql
        .raw(
          `ANALYZE TABLE \`${AppTableName}\`, \`${EvaluationTableName}\`, \`${EvalItemTableName}\``
        )
        .execute(obDb);

      const explainCapture = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: EvaluationRecoveryRepoToken
      });
      const teamCaptured = await explainCapture.captureNonTx(async () => {
        const rows = await Array.fromAsync(
          repo.iterateRecoveryCandidates({ pausedError: 'quota', teamId: targetTeamId })
        );
        expect(rows.map((r) => r._id).sort()).toEqual([...expectedTargetPausedIds].sort());
      });
      expect(teamCaptured.length).toBeGreaterThanOrEqual(4);

      const teamPlans = await explainCapture.explainQueries(teamCaptured);
      const expectedTeamIdx = /TABLE GET|PRIMARY|fg_evals_team_id|fg_eval_items_eval_status_id/i;
      for (const entry of teamPlans) {
        expect(entry.plan, `${entry.sql}\n${entry.plan}`).not.toMatch(/TABLE FULL SCAN/i);
        expect(
          expectedTeamIdx.test(entry.plan),
          `Query should hit expected index:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }

      const globalCaptured = await explainCapture.captureNonTx(async () => {
        const ids = await Array.fromAsync(repo.iterateRunnableIds());
        expect(ids.length).toBe(105);
      });
      // >200 行总表跨越 3 页覆盖索引倒扫 + 主键回表 + apps 校验
      expect(globalCaptured.length).toBeGreaterThanOrEqual(6);
      const globalPlans = await explainCapture.explainQueries(globalCaptured, {
        allowedUnfilteredFullScans: {
          reversePagination: [{ table: EvaluationTableName, indexNames: ['fg_evals_team_id'] }]
        }
      });
      const expectedGlobalIdx = /TABLE GET|fg_evals_team_id|fg_eval_items_eval_status_id/i;
      let globalFullScanCount = 0;
      for (const entry of globalPlans) {
        if (/TABLE FULL SCAN/i.test(entry.plan)) {
          globalFullScanCount += 1;
          expect(entry.plan).toMatch(/evals\(fg_evals_team_id,Reverse\)/i);
          expect(entry.plan).toContain('is_index_back=false');
          expect(entry.plan).toContain('limit(100)');
        }
        expect(
          expectedGlobalIdx.test(entry.plan),
          `Query should hit expected index:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }
      // 仅首页无筛选倒扫命中固化窄例外，第 2/3 页 keyset 游标均须走 TABLE RANGE SCAN。
      expect(globalFullScanCount).toBe(1);

      // 覆盖 Pro 定时补建真实入口 iterateRecoveryCandidates({ pausedError }) 的全局分页、结果集与 EXPLAIN（含二进制 OR 条件）。
      const globalPausedCaptured = await explainCapture.captureNonTx(async () => {
        const candidates = await Array.fromAsync(
          repo.iterateRecoveryCandidates({ pausedError: 'quota' })
        );
        expect(candidates).toHaveLength(215);
        expect(candidates.map((row) => row._id).sort()).toEqual(
          [
            ...expectedTargetPausedIds,
            ...evalRows.filter((row) => row.error_message === null).map((row) => String(row._id))
          ].sort()
        );
      });
      expect(globalPausedCaptured.length).toBeGreaterThanOrEqual(6);
      expect(
        globalPausedCaptured.some((entry) =>
          /CAST\(`error_message`\s+AS\s+BINARY\)\s*=/i.test(entry.sql)
        )
      ).toBe(true);
      const globalPausedPlans = await explainCapture.explainQueries(globalPausedCaptured, {
        allowedUnfilteredFullScans: {
          reversePagination: [{ table: EvaluationTableName, indexNames: ['fg_evals_team_id'] }]
        }
      });
      let globalPausedFullScanCount = 0;
      for (const entry of globalPausedPlans) {
        if (/TABLE FULL SCAN/i.test(entry.plan)) {
          globalPausedFullScanCount += 1;
          expect(entry.plan).toMatch(/evals\(fg_evals_team_id,Reverse\)/i);
          expect(entry.plan).toContain('is_index_back=false');
          expect(entry.plan).toContain('limit(100)');
        }
        expect(
          expectedGlobalIdx.test(entry.plan),
          `Query should hit expected index:\n${entry.sql}\n${entry.plan}`
        ).toBe(true);
      }
      expect(globalPausedFullScanCount).toBe(1);
    }, 120_000);
  }
);
