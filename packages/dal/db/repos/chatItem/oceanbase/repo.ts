import { isDeepStrictEqual } from 'node:util';
import {
  sql,
  type AliasedRawBuilder,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type Selectable,
  type SelectQueryBuilder,
  type SqlBool,
  type UpdateObject
} from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid, hashStr, replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { AdminFbkSchema, type AdminFbkType } from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import {
  WorkflowBuilderVersionSchema,
  type WorkflowBuilderVersion
} from '@fastgpt/global/core/workflow/builder/type';
import type { InteractiveCardStatus } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OCEANBASE_INT64_MAX,
  OceanBaseRepositoryBase,
  compareOceanBaseUtf8,
  decodeOceanBaseThreeStateJson,
  decodeOceanBaseThreeStateString,
  parseOceanBaseIntegerColumn,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  parseOceanBaseUtf8Binary,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
import type { RawBuilder } from 'kysely';
import { dedupeNonEmptyStrings, omitUndefinedFields, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CHAT_ITEM_CHUNK_SIZE,
  ChatItemAppLogExportStatsRowSchema,
  ChatItemAppLogPageStatsRowSchema,
  ChatItemFeedbackFilterTypeSchema,
  ChatItemFeedbackStatsReadSchema,
  ChatItemInlineResponseReadModeSchema,
  ChatItemInlineResponseReadSchema,
  ChatItemInteractiveEntryPatchSchema,
  ChatItemInteractiveTailReadSchema,
  ChatItemInteractiveUpdateReadSchema,
  ChatItemLogPushReadSchema,
  ChatItemProjectedReadSchema,
  ChatItemReadSchema,
  ChatItemRefReadSchema,
  ChatItemRoleSchema,
  ChatItemSelectableFieldSchema,
  ChatItemTimeReadSchema,
  ChatItemUserFeedbackReadSchema,
  ChatItemValueReadSchema,
  ChatItemWorkflowBuilderVersionItemReadSchema,
  CreateChatItemWriteSchema,
  FinalizeChatItemWriteSchema,
  UpdateInteractiveCardStatusWriteSchema,
  UpdateInteractiveChatItemWriteSchema,
  UpdateUserFeedbackWriteSchema,
  type ChatItemAppLogExportStatsDTO,
  type ChatItemAppLogPageStatsDTO,
  type ChatItemChatScope,
  type ChatItemFeedbackFilterType,
  type ChatItemFeedbackStatsDTO,
  type ChatItemIdRange,
  type ChatItemInlineResponseDTO,
  type ChatItemInlineResponseReadMode,
  type ChatItemInteractiveEntryPatch,
  type ChatItemInteractiveTailDTO,
  type ChatItemInteractiveUpdateDTO,
  type ChatItemLogPushDTO,
  type ChatItemOwnerFilter,
  type ChatItemProjectedDTO,
  type ChatItemRefDTO,
  type ChatItemRepository,
  type ChatItemSelectableField,
  type ChatItemSourceScope,
  type ChatItemTimeDTO,
  type ChatItemUserFeedbackDTO,
  type ChatItemValueDTO,
  type ChatItemWorkflowBuilderVersionItemDTO,
  type CreateChatItemWriteInput,
  type FinalizeChatItemWriteInput,
  type UpdateInteractiveChatItemWriteInput
} from '../repo.type';
import { ChatItemTableName, type ChatItemDatabase, type ChatItemOceanBaseRow } from './table';

const DEFAULT_CITED_COLLECTION_WINDOW_LIMIT = 50;
const NonNegativeIntSchema = z.number().int().nonnegative();
const DATA_ID_LOOKUP_CHUNK_SIZE = 400;

const EMPTY_FEEDBACK_STATS: ChatItemFeedbackStatsDTO = {
  goodFeedbackCount: 0,
  badFeedbackCount: 0,
  unreadGoodFeedbackCount: 0,
  unreadBadFeedbackCount: 0
};

/** 与 Mongo `READABLE_CHAT_ITEM_EXPR` 对齐：仅将角色合法且 `value` 为数组的行计入分页、总数与游标探测。 */
const READABLE_CHAT_ITEM_SQL = sql<SqlBool>`obj IN ('Human', 'AI', 'System') AND JSON_TYPE(value) = 'ARRAY'`;

const FIELD_TO_COLUMNS: Record<ChatItemSelectableField, readonly (keyof ChatItemOceanBaseRow)[]> = {
  dataId: ['data_id'],
  obj: ['obj'],
  value: ['value'],
  memories: ['memories'],
  adminFeedback: ['admin_feedback'],
  userGoodFeedback: ['user_good_feedback', 'user_good_feedback_is_null'],
  userBadFeedback: ['user_bad_feedback', 'user_bad_feedback_is_null'],
  time: ['time'],
  hideInUI: ['hide_in_ui'],
  durationSeconds: ['duration_seconds'],
  errorMsg: ['error_msg'],
  customFeedbacks: ['custom_feedbacks'],
  isFeedbackRead: ['is_feedback_read'],
  deleteTime: ['delete_time'],
  citeCollectionIds: ['cite_collection_ids'],
  responseData: ['response_data']
};

const computeValueFlags = (value: unknown) => {
  let hasContextCheckpoint = 0;
  let hasPlan = 0;
  let hasWorkflowBuilderVersion = 0;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isPlainRecord(entry)) continue;
      if (typeof entry.contextCheckpoint === 'string' && entry.displayOnly !== true) {
        hasContextCheckpoint = 1;
      }
      if (Object.hasOwn(entry, 'plan') && entry.plan !== undefined && entry.displayOnly !== true) {
        hasPlan = 1;
      }
      if (
        Object.hasOwn(entry, 'workflowBuilderVersion') &&
        entry.workflowBuilderVersion !== undefined
      ) {
        hasWorkflowBuilderVersion = 1;
      }
    }
  }
  return {
    has_context_checkpoint: hasContextCheckpoint,
    has_plan: hasPlan,
    has_workflow_builder_version: hasWorkflowBuilderVersion
  };
};

const encodeThreeStateFeedback = (
  value: string | null | undefined,
  col: string,
  isNullCol: string
): Record<string, RawBuilder<string> | number | null> => {
  if (value === undefined) {
    return { [col]: null, [isNullCol]: 0 };
  }
  if (value === null) {
    return { [col]: null, [isNullCol]: 1 };
  }
  return { [col]: sqlOceanBaseUtf8Bin(value), [isNullCol]: 0 };
};

const decodeThreeStateResponseData = (
  rawValue: unknown,
  jsonType: unknown
): unknown[] | null | undefined => {
  const parsed = decodeOceanBaseThreeStateJson(rawValue, jsonType);
  return parsed === null || Array.isArray(parsed) ? parsed : undefined;
};

type ProjectedJsonTypeSelect =
  | AliasedRawBuilder<string | null, 'response_data_json_type'>
  | AliasedRawBuilder<string | null, 'admin_feedback_json_type'>;

const appendProjectedJsonTypeSelects = (
  columns: readonly (keyof ChatItemOceanBaseRow)[],
  fieldSpec: Pick<
    ReturnType<typeof validateSelectableFields>,
    'includeResponseDataType' | 'includeAdminFeedbackType'
  >
): Array<keyof ChatItemOceanBaseRow | ProjectedJsonTypeSelect> => {
  const selectList: Array<keyof ChatItemOceanBaseRow | ProjectedJsonTypeSelect> = [...columns];
  if (fieldSpec.includeResponseDataType) {
    selectList.push(sql<string | null>`JSON_TYPE(response_data)`.as('response_data_json_type'));
  }
  if (fieldSpec.includeAdminFeedbackType) {
    selectList.push(sql<string | null>`JSON_TYPE(admin_feedback)`.as('admin_feedback_json_type'));
  }
  return selectList;
};

const projectQuoteAuthResponseNode = (node: unknown): unknown => {
  if (!isPlainRecord(node)) return node;
  const projected: Record<string, unknown> = {};
  if (node.id !== undefined) projected.id = node.id;
  if (node.parentId !== undefined) projected.parentId = node.parentId;
  if (node.moduleType !== undefined) projected.moduleType = node.moduleType;
  if (Array.isArray(node.quoteList)) {
    projected.quoteList = node.quoteList.map((quote) => {
      if (!isPlainRecord(quote)) return quote;
      return omitUndefinedFields({
        id: quote.id,
        collectionId: quote.collectionId
      });
    });
  }
  for (const field of childrenResponseFields) {
    if (Array.isArray(node[field])) {
      projected[field] = node[field].map(projectQuoteAuthResponseNode);
    } else if (node[field] !== undefined) {
      projected[field] = node[field];
    }
  }
  return projected;
};

const validateSelectableFields = (fields?: readonly ChatItemSelectableField[]) => {
  const validFields: ChatItemSelectableField[] = [];
  const columnSet = new Set<keyof ChatItemOceanBaseRow>(['_id']);
  let includeResponseDataType = false;
  let includeAdminFeedbackType = false;
  if (fields !== undefined) {
    for (const field of fields) {
      const valid = ChatItemSelectableFieldSchema.parse(field);
      validFields.push(valid);
      for (const col of FIELD_TO_COLUMNS[valid]) {
        columnSet.add(col);
      }
      if (valid === 'responseData') {
        includeResponseDataType = true;
      } else if (valid === 'adminFeedback') {
        includeAdminFeedbackType = true;
      }
    }
  }
  return {
    validFields,
    columns: [...columnSet],
    includeResponseDataType,
    includeAdminFeedbackType
  };
};

const mapProjectedRow = (
  row: Partial<Selectable<ChatItemOceanBaseRow>> & {
    response_data_json_type?: string | null;
    admin_feedback_json_type?: string | null;
  },
  validFields: readonly ChatItemSelectableField[]
): Record<string, unknown> => {
  const mapped: Record<string, unknown> = { _id: row._id };
  for (const field of validFields) {
    switch (field) {
      case 'dataId':
        if (row.data_id !== null && row.data_id !== undefined) mapped.dataId = row.data_id;
        break;
      case 'obj':
        if (row.obj !== null && row.obj !== undefined) mapped.obj = row.obj;
        break;
      case 'value':
        if (row.value !== null && row.value !== undefined) {
          mapped.value = parseOceanBaseJsonColumn(row.value);
        }
        break;
      case 'memories':
        if (row.memories !== null && row.memories !== undefined) {
          mapped.memories = parseOceanBaseJsonColumn(row.memories);
        }
        break;
      case 'adminFeedback': {
        const af = decodeOceanBaseThreeStateJson(row.admin_feedback, row.admin_feedback_json_type);
        if (af !== undefined) {
          mapped.adminFeedback = af;
        }
        break;
      }
      case 'userGoodFeedback': {
        const fb = decodeOceanBaseThreeStateString(
          row.user_good_feedback,
          row.user_good_feedback_is_null
        );
        if (fb !== undefined) mapped.userGoodFeedback = fb;
        break;
      }
      case 'userBadFeedback': {
        const fb = decodeOceanBaseThreeStateString(
          row.user_bad_feedback,
          row.user_bad_feedback_is_null
        );
        if (fb !== undefined) mapped.userBadFeedback = fb;
        break;
      }
      case 'time':
        if (row.time !== null && row.time !== undefined) mapped.time = row.time;
        break;
      case 'hideInUI':
        if (row.hide_in_ui !== null && row.hide_in_ui !== undefined) {
          mapped.hideInUI = parseOceanBaseTinyIntBoolean(row.hide_in_ui);
        }
        break;
      case 'durationSeconds':
        if (row.duration_seconds !== null && row.duration_seconds !== undefined) {
          mapped.durationSeconds = Number(row.duration_seconds);
        }
        break;
      case 'errorMsg':
        if (row.error_msg !== null && row.error_msg !== undefined) mapped.errorMsg = row.error_msg;
        break;
      case 'customFeedbacks':
        if (row.custom_feedbacks !== null && row.custom_feedbacks !== undefined) {
          mapped.customFeedbacks = parseOceanBaseJsonColumn(row.custom_feedbacks);
        }
        break;
      case 'isFeedbackRead':
        if (row.is_feedback_read !== null && row.is_feedback_read !== undefined) {
          mapped.isFeedbackRead = parseOceanBaseTinyIntBoolean(row.is_feedback_read);
        }
        break;
      case 'deleteTime':
        if (row.delete_time === null) {
          mapped.deleteTime = null;
        } else if (row.delete_time !== undefined) {
          mapped.deleteTime = row.delete_time;
        }
        break;
      case 'citeCollectionIds':
        if (row.cite_collection_ids !== null && row.cite_collection_ids !== undefined) {
          mapped.citeCollectionIds = parseOceanBaseJsonColumn(row.cite_collection_ids);
        }
        break;
      case 'responseData': {
        const rd = decodeThreeStateResponseData(row.response_data, row.response_data_json_type);
        if (rd !== undefined) mapped.responseData = rd;
        break;
      }
    }
  }
  return mapped;
};

const sqlAdminFeedbackIsTruthy = () =>
  sql<number>`CASE
    WHEN admin_feedback IS NULL THEN 0
    WHEN JSON_TYPE(admin_feedback) = 'NULL' THEN 0
    WHEN JSON_TYPE(admin_feedback) = 'BOOLEAN' THEN IF(admin_feedback = CAST('true' AS JSON), 1, 0)
    WHEN JSON_TYPE(admin_feedback) IN ('INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL') THEN IF(CAST(admin_feedback AS DOUBLE) = 0, 0, 1)
    ELSE 1
  END`;

const isAdminFeedbackTruthy = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== false && value !== 0 && !Number.isNaN(value);

const sumFiniteResponseDataPoints = (rawResponseData: unknown, jsonType: unknown): number => {
  const parsed = decodeOceanBaseThreeStateJson(rawResponseData, jsonType);
  if (parsed === undefined || parsed === null) return 0;
  if (!Array.isArray(parsed)) {
    // 对齐 Mongo `$reduce({ input: { $ifNull: ['$responseData', []] } })`：仅缺失和 null 归零，其余非数组拒绝。
    throw new TypeError(`Invalid legacy inline responseData: expected array, got ${typeof parsed}`);
  }
  let total = 0;
  for (const node of parsed) {
    if (!isPlainRecord(node)) continue;
    const pts = node.totalPoints;
    if (pts === undefined || pts === null) continue;
    if (typeof pts !== 'number') {
      // 对齐 Mongo `$add`：历史内联 `totalPoints` 为字符串等非数值时抛错而非静默归零。
      throw new TypeError(
        `Invalid legacy inline responseData.totalPoints: expected number, got ${typeof pts}`
      );
    }
    if (Number.isFinite(pts)) {
      total += pts;
    }
  }
  return total;
};

/** ChatItem 仓储的 OceanBase（Kysely）策略实现（物理表名保持 `chatitems`）。 */
export class OceanBaseChatItemRepository
  extends OceanBaseRepositoryBase<
    ChatItemDatabase,
    typeof ChatItemTableName,
    typeof ChatItemReadSchema
  >
  implements ChatItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatItemTableName,
      readSchema: ChatItemReadSchema,
      runtime
    });
  }

  private resolveChatScope({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false
  }: ChatItemChatScope & ChatItemOwnerFilter & { includeDeleted?: boolean }): {
    sourceType: string;
    appId: string;
    chatId: string;
    teamId?: string;
    tmbId?: string;
    includeDeleted: boolean;
  } | null {
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }
    let normalizedTeamId: string | undefined;
    if (teamId !== undefined) {
      const id = this.tryNormalizeId(teamId);
      if (id === null) return null;
      normalizedTeamId = id;
    }
    let normalizedTmbId: string | undefined;
    if (tmbId !== undefined) {
      const id = this.tryNormalizeId(tmbId);
      if (id === null) return null;
      normalizedTmbId = id;
    }
    return {
      sourceType: validSourceType,
      appId,
      chatId,
      ...(normalizedTeamId !== undefined ? { teamId: normalizedTeamId } : {}),
      ...(normalizedTmbId !== undefined ? { tmbId: normalizedTmbId } : {}),
      includeDeleted
    };
  }

  private resolveIdRange(range?: ChatItemIdRange):
    | {
        gt?: string;
        gte?: string;
        lt?: string;
        lte?: string;
      }
    | null
    | undefined {
    if (range === undefined) return undefined;
    const out: { gt?: string; gte?: string; lt?: string; lte?: string } = {};
    for (const key of ['gt', 'gte', 'lt', 'lte'] as const) {
      const val = range[key];
      if (val !== undefined) {
        const normalized = this.tryNormalizeId(val);
        if (normalized === null) return null;
        out[key] = normalized;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private async selectProjectedRows(
    executor: Kysely<ChatItemDatabase>,
    fieldSpec: ReturnType<typeof validateSelectableFields>,
    applyQuery: (
      qb: SelectQueryBuilder<ChatItemDatabase, typeof ChatItemTableName, Record<string, never>>
    ) => SelectQueryBuilder<ChatItemDatabase, typeof ChatItemTableName, Record<string, never>>
  ): Promise<Record<string, unknown>[]> {
    const filtered = applyQuery(executor.selectFrom(ChatItemTableName));
    const selectList = appendProjectedJsonTypeSelects(fieldSpec.columns, fieldSpec);
    const rows = (await filtered.select(selectList).execute()) as Array<
      Partial<Selectable<ChatItemOceanBaseRow>> & {
        response_data_json_type?: string | null;
        admin_feedback_json_type?: string | null;
      }
    >;
    return rows.map((row) => mapProjectedRow(row, fieldSpec.validFields));
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateChatItemWriteInput[];
  } & DbWriteOptions): Promise<ChatItemRefDTO[]> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const rowsToInsert = [];
    const createdRefs: ChatItemRefDTO[] = [];

    for (const item of items) {
      const parsed = CreateChatItemWriteSchema.parse(item);
      const id = this.normalizeId(parsed._id ?? createEntityId());
      const dataId = parsed.dataId ?? getNanoid(24);
      const value = parsed.value ?? [];
      const flags = computeValueFlags(value);
      rowsToInsert.push({
        _id: id,
        team_id: this.normalizeId(parsed.teamId),
        tmb_id: this.normalizeId(parsed.tmbId),
        user_id: parsed.userId !== undefined ? this.normalizeId(parsed.userId) : null,
        source_type: parsed.sourceType,
        app_id: this.normalizeId(parsed.sourceId),
        chat_id: Buffer.from(parsed.chatId, 'utf8'),
        data_id: sqlOceanBaseUtf8Bin(dataId),
        time: parsed.time ?? now,
        hide_in_ui: (parsed.hideInUI ?? false) ? 1 : 0,
        obj: parsed.obj,
        value: sqlOceanBaseJson(value),
        memories: parsed.memories !== undefined ? sqlOceanBaseJson(parsed.memories) : null,
        error_msg: parsed.errorMsg !== undefined ? sqlOceanBaseUtf8Bin(parsed.errorMsg) : null,
        duration_seconds: parsed.durationSeconds ?? null,
        cite_collection_ids: sqlOceanBaseJson(parsed.citeCollectionIds ?? []),
        user_good_feedback:
          parsed.userGoodFeedback !== undefined && parsed.userGoodFeedback !== null
            ? sqlOceanBaseUtf8Bin(parsed.userGoodFeedback)
            : null,
        user_good_feedback_is_null: parsed.userGoodFeedback === null ? 1 : 0,
        user_bad_feedback:
          parsed.userBadFeedback !== undefined && parsed.userBadFeedback !== null
            ? sqlOceanBaseUtf8Bin(parsed.userBadFeedback)
            : null,
        user_bad_feedback_is_null: parsed.userBadFeedback === null ? 1 : 0,
        custom_feedbacks: sqlOceanBaseJson(parsed.customFeedbacks ?? []),
        admin_feedback:
          parsed.adminFeedback !== undefined ? sqlOceanBaseJson(parsed.adminFeedback) : null,
        is_feedback_read:
          parsed.isFeedbackRead !== undefined ? (parsed.isFeedbackRead ? 1 : 0) : null,
        delete_time: parsed.deleteTime ?? null,
        version: 0,
        ...flags,
        response_data: null
      });
      createdRefs.push(this.parseRow({ _id: id, dataId }, ChatItemRefReadSchema));
    }

    for (const chunk of this.chunkBatch(rowsToInsert, CHAT_ITEM_CHUNK_SIZE)) {
      await this.withUniqueConflict(() =>
        executor.insertInto(ChatItemTableName).values(chunk).executeTakeFirst()
      );
    }

    return createdRefs;
  }

  async softDeleteByDataIds({
    sourceType,
    sourceId,
    chatId,
    dataIds,
    deleteTime,
    tx
  }: ChatItemChatScope & {
    dataIds: readonly string[];
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const validDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return 0;
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return 0;
    }

    let modifiedTotal = 0;
    const chatIdBuf = Buffer.from(chatId, 'utf8');
    for (const chunk of this.chunkBatch(uniqueDataIds, DATA_ID_LOOKUP_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(ChatItemTableName)
        .set({ delete_time: validDeleteTime })
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', chatIdBuf)
        .where('delete_time', 'is', null)
        .where((eb) =>
          eb.or(
            chunk.map((dataId) =>
              eb.and([
                eb('data_id_hash', '=', hashStr(dataId)),
                sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`
              ])
            )
          )
        )
        .executeTakeFirst();
      modifiedTotal += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    }

    return modifiedTotal;
  }

  async deleteBySource({
    sourceType,
    sourceId,
    limit,
    chatIds,
    tx
  }: ChatItemSourceScope & {
    limit?: number;
    chatIds?: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return 0;
    }

    const orderByColumns = ['chat_id', 'delete_time', '_id'] as const;
    const buildScope =
      (chunk?: readonly string[]) =>
      (eb: ExpressionBuilder<ChatItemDatabase, typeof ChatItemTableName>) => {
        const conds: Expression<SqlBool>[] = [
          eb('source_type', '=', validSourceType),
          eb('app_id', '=', appId)
        ];
        if (chunk !== undefined) {
          conds.push(sqlOceanBaseVarbinaryIn('chat_id', chunk));
        }
        return eb.and(conds);
      };

    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OCEANBASE_DELETE_BATCH_LIMIT) {
        throw new RangeError('Invalid deletion page size');
      }
      const uniqueChatIds = chatIds !== undefined ? Array.from(new Set(chatIds)) : undefined;
      if (uniqueChatIds !== undefined && uniqueChatIds.length === 0) {
        return 0;
      }

      const chunks: Array<string[] | undefined> =
        uniqueChatIds !== undefined
          ? this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)
          : [undefined];
      let deletedTotal = 0;
      for (const chunk of chunks) {
        const deleted = await this.deleteManyPage({
          limit: limit - deletedTotal,
          applyScope: buildScope(chunk),
          orderByColumns,
          tx
        });
        deletedTotal += deleted;
        if (deletedTotal >= limit || (chunks.length === 1 && deleted > 0)) {
          return deletedTotal;
        }
      }
      return deletedTotal;
    }

    if (chatIds === undefined) {
      if (tx === undefined) {
        return this.deleteAllPages({
          applyScope: buildScope(),
          orderByColumns
        });
      }
      const res = await executor
        .deleteFrom(ChatItemTableName)
        .where(buildScope())
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)) {
      if (tx === undefined) {
        deletedTotal += await this.deleteAllPages({
          applyScope: buildScope(chunk),
          orderByColumns
        });
        continue;
      }
      const res = await executor
        .deleteFrom(ChatItemTableName)
        .where(buildScope(chunk))
        .executeTakeFirst();
      deletedTotal += Number(res.numDeletedRows ?? 0n);
    }
    return deletedTotal;
  }

  async reassignChatId({
    sourceType,
    sourceId,
    fromChatId,
    toChatId,
    tx
  }: ChatItemSourceScope & {
    fromChatId: string;
    toChatId: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || fromChatId.length === 0 || toChatId.length === 0) {
      return 0;
    }

    const res = await executor
      .updateTable(ChatItemTableName)
      .set({ chat_id: Buffer.from(toChatId, 'utf8') })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(fromChatId, 'utf8'))
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }

  async findExistingDataId({
    sourceType,
    sourceId,
    chatId,
    dataIds,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataIds: readonly string[];
    obj?: ChatRoleEnum;
  } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return null;
    }

    const chatIdBuf = Buffer.from(chatId, 'utf8');
    for (const chunk of this.chunkBatch(uniqueDataIds, DATA_ID_LOOKUP_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(ChatItemTableName)
        .select(['_id', 'data_id'])
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', chatIdBuf)
        .where((eb) =>
          eb.or(
            chunk.map((dataId) =>
              eb.and([
                eb('data_id_hash', '=', hashStr(dataId)),
                sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`
              ])
            )
          )
        );
      if (validObj !== undefined) {
        query = query.where('obj', '=', validObj);
      }
      const row = await query.limit(1).executeTakeFirst();
      if (row !== undefined && row.data_id.length > 0) {
        return row.data_id;
      }
    }

    return null;
  }

  async findActiveRefByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    obj: ChatRoleEnum;
  } & DbReadOptions): Promise<ChatItemRefDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted: false });
    if (scope === null || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'data_id'])
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', validObj)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow({ _id: row._id, dataId: row.data_id }, ChatItemRefReadSchema)
      : null;
  }

  async findTimeByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemTimeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'time'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow({ _id: row._id, time: row.time }, ChatItemTimeReadSchema)
      : null;
  }

  async findAiInlineResponseByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    mode = 'full',
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    mode?: ChatItemInlineResponseReadMode;
  } & DbReadOptions): Promise<ChatItemInlineResponseDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const resolvedMode = ChatItemInlineResponseReadModeSchema.parse(mode);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select([
        '_id',
        'data_id',
        'obj',
        'response_data',
        sql<string | null>`JSON_TYPE(response_data)`.as('response_data_json_type')
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', ChatRoleEnum.AI)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const decoded = decodeThreeStateResponseData(row.response_data, row.response_data_json_type);
    const responseData =
      resolvedMode === 'quoteAuth'
        ? Array.isArray(decoded)
          ? decoded.map(projectQuoteAuthResponseNode)
          : undefined
        : decoded;

    return this.parseRow(
      {
        _id: row._id,
        dataId: row.data_id,
        obj: row.obj,
        ...(responseData !== undefined ? { responseData } : {})
      },
      ChatItemInlineResponseReadSchema
    );
  }

  async findAiUserFeedbackByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemUserFeedbackDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select([
        '_id',
        'obj',
        'user_good_feedback',
        'user_good_feedback_is_null',
        'user_bad_feedback',
        'user_bad_feedback_is_null'
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', ChatRoleEnum.AI)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const userGoodFeedback = decodeOceanBaseThreeStateString(
      row.user_good_feedback,
      row.user_good_feedback_is_null
    );
    const userBadFeedback = decodeOceanBaseThreeStateString(
      row.user_bad_feedback,
      row.user_bad_feedback_is_null
    );
    return this.parseRow(
      {
        _id: row._id,
        obj: row.obj,
        ...(userGoodFeedback !== undefined ? { userGoodFeedback } : {}),
        ...(userBadFeedback !== undefined ? { userBadFeedback } : {})
      },
      ChatItemUserFeedbackReadSchema
    );
  }

  async findLogPushItemById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<ChatItemLogPushDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const itemId = this.tryNormalizeId(id);
    if (itemId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select([
        '_id',
        'obj',
        'data_id',
        'value',
        'user_good_feedback',
        'user_good_feedback_is_null',
        'user_bad_feedback',
        'user_bad_feedback_is_null',
        'time'
      ])
      .where('_id', '=', itemId)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseRow(
      {
        _id: row._id,
        obj: row.obj,
        dataId: row.data_id,
        value: parseOceanBaseJsonColumn(row.value),
        userGoodFeedback: decodeOceanBaseThreeStateString(
          row.user_good_feedback,
          row.user_good_feedback_is_null
        ),
        userBadFeedback: decodeOceanBaseThreeStateString(
          row.user_bad_feedback,
          row.user_bad_feedback_is_null
        ),
        time: row.time
      },
      ChatItemLogPushReadSchema
    );
  }

  async findActiveAiForInteractiveUpdate({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemInteractiveUpdateDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted: false });
    if (scope === null || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select([
        '_id',
        'obj',
        'version',
        'value',
        'custom_feedbacks',
        'cite_collection_ids',
        'memories',
        'duration_seconds'
      ])
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', ChatRoleEnum.AI)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const version = parseOceanBaseIntegerColumn(row.version);
    return this.parseRow(
      {
        _id: row._id,
        obj: row.obj,
        version: version === undefined ? null : version,
        value: parseOceanBaseJsonColumn(row.value),
        customFeedbacks: parseOceanBaseJsonColumn(row.custom_feedbacks),
        citeCollectionIds: parseOceanBaseJsonColumn(row.cite_collection_ids),
        memories: parseOceanBaseJsonColumn(row.memories),
        durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : undefined
      },
      ChatItemInteractiveUpdateReadSchema
    );
  }

  async findLatestActiveInteractiveTail({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatItemChatScope & DbReadOptions): Promise<ChatItemInteractiveTailDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted: false });
    if (scope === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'data_id', 'obj', 'value'])
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('delete_time', 'is', null)
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const rawValue = parseOceanBaseJsonColumn(row.value);
    const tailValue = Array.isArray(rawValue)
      ? rawValue.map((entry) =>
          isPlainRecord(entry)
            ? omitUndefinedFields({
                interactive: entry.interactive,
                displayOnly: entry.displayOnly
              })
            : {}
        )
      : undefined;

    return this.parseRow(
      {
        _id: row._id,
        dataId: row.data_id,
        obj: row.obj,
        ...(tailValue !== undefined ? { value: tailValue } : {})
      },
      ChatItemInteractiveTailReadSchema
    );
  }

  async findActiveValueByScope({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    dataId,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId: string;
    tmbId: string;
    dataId: string;
    obj: ChatRoleEnum;
  } & DbReadOptions): Promise<ChatItemValueDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scope === null || dataId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'value'])
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('team_id', '=', scope.teamId!)
      .where('tmb_id', '=', scope.tmbId!)
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', validObj)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          { _id: row._id, value: parseOceanBaseJsonColumn(row.value) },
          ChatItemValueReadSchema
        )
      : null;
  }

  async countByChat({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted });
    if (scope === null) {
      return 0;
    }

    let query = executor
      .selectFrom(ChatItemTableName)
      .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where(READABLE_CHAT_ITEM_SQL);
    if (!scope.includeDeleted) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async findByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    obj?: ChatRoleEnum;
    includeDeleted?: boolean;
    fields?: readonly ChatItemSelectableField[];
  } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted });
    if (scope === null || dataId.length === 0) {
      return null;
    }

    const mappedRows = await this.selectProjectedRows(executor, fieldSpec, (qb) => {
      let q = qb
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where('data_id_hash', '=', hashStr(dataId))
        .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`);
      if (validObj !== undefined) q = q.where('obj', '=', validObj);
      if (!scope.includeDeleted) q = q.where('delete_time', 'is', null);
      return q.limit(1);
    });

    return mappedRows[0] !== undefined
      ? this.parseRow(mappedRows[0], ChatItemProjectedReadSchema)
      : null;
  }

  async findLatestContextCheckpoint({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields?: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scope === null) {
      return null;
    }

    const mappedRows = await this.selectProjectedRows(executor, fieldSpec, (qb) => {
      let q = qb
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where('obj', '=', ChatRoleEnum.AI)
        .where('has_context_checkpoint', '=', 1);
      if (scope.teamId !== undefined) q = q.where('team_id', '=', scope.teamId);
      if (scope.tmbId !== undefined) q = q.where('tmb_id', '=', scope.tmbId);
      if (!scope.includeDeleted) q = q.where('delete_time', 'is', null);
      return q.orderBy('_id', 'desc').limit(1);
    });

    return mappedRows[0] !== undefined
      ? this.parseRow(mappedRows[0], ChatItemProjectedReadSchema)
      : null;
  }

  async findLatestPlan({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scope === null) {
      return null;
    }

    const mappedRows = await this.selectProjectedRows(executor, fieldSpec, (qb) => {
      let q = qb
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where('obj', '=', ChatRoleEnum.AI)
        .where('has_plan', '=', 1);
      if (scope.teamId !== undefined) q = q.where('team_id', '=', scope.teamId);
      if (scope.tmbId !== undefined) q = q.where('tmb_id', '=', scope.tmbId);
      if (!scope.includeDeleted) q = q.where('delete_time', 'is', null);
      return q.orderBy('_id', 'desc').limit(1);
    });

    return mappedRows[0] !== undefined
      ? this.parseRow(mappedRows[0], ChatItemProjectedReadSchema)
      : null;
  }

  async listByChat({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    sortDirection,
    idRange,
    offset,
    limit,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields: readonly ChatItemSelectableField[];
      sortDirection: 'asc' | 'desc';
      idRange?: ChatItemIdRange;
      offset?: number;
      limit?: number;
    } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scope === null) {
      return [];
    }

    const range = this.resolveIdRange(idRange);
    if (range === null) {
      return [];
    }

    const truncatedOffset =
      offset !== undefined && Number.isFinite(offset) ? Math.trunc(offset) : undefined;
    const safeOffset =
      truncatedOffset !== undefined && truncatedOffset > 0 ? truncatedOffset : undefined;
    const truncatedLimit =
      limit !== undefined && Number.isFinite(limit) ? Math.trunc(limit) : undefined;
    const targetLimit =
      truncatedLimit !== undefined && truncatedLimit > 0 ? truncatedLimit : undefined;
    const safeOffsetBig = safeOffset !== undefined ? BigInt(safeOffset) : 0n;
    if (safeOffset !== undefined && safeOffsetBig >= OCEANBASE_INT64_MAX) {
      return [];
    }
    const targetLimitBig = targetLimit !== undefined ? BigInt(targetLimit) : undefined;
    const remainingBig = OCEANBASE_INT64_MAX - safeOffsetBig;
    const toSqlLimit = (val: bigint): number | RawBuilder<number> =>
      val <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(val)
        : sql<number>`${sql.raw(val.toString())}`;

    const mappedRows = await this.selectProjectedRows(executor, fieldSpec, (qb) => {
      let q = qb
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where(READABLE_CHAT_ITEM_SQL);
      if (scope.teamId !== undefined) q = q.where('team_id', '=', scope.teamId);
      if (scope.tmbId !== undefined) q = q.where('tmb_id', '=', scope.tmbId);
      if (!scope.includeDeleted) q = q.where('delete_time', 'is', null);
      if (range?.gt !== undefined) q = q.where('_id', '>', range.gt);
      if (range?.gte !== undefined) q = q.where('_id', '>=', range.gte);
      if (range?.lt !== undefined) q = q.where('_id', '<', range.lt);
      if (range?.lte !== undefined) q = q.where('_id', '<=', range.lte);
      q = q.orderBy('_id', sortDirection === 'asc' ? 'asc' : 'desc');
      if (targetLimitBig !== undefined) {
        // SeekDB 按有符号 INT64 运算 LIMIT + OFFSET，防止 targetLimit 或 offset + targetLimit 溢出。
        const effectiveLimitBig = targetLimitBig > remainingBig ? remainingBig : targetLimitBig;
        q = q.limit(toSqlLimit(effectiveLimitBig));
      } else if (safeOffset !== undefined) {
        // 安全整数偏移配 MAX_SAFE_INTEGER 留足加法余量，超大偏移按 OCEANBASE_INT64_MAX 扣减。
        q = q.limit(
          safeOffset <= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : toSqlLimit(remainingBig)
        );
      }
      if (safeOffset !== undefined) q = q.offset(toSqlLimit(safeOffsetBig));
      return q;
    });

    return this.parseList(mappedRows, ChatItemProjectedReadSchema);
  }

  async findPairedIdByDataIdAndRole({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    dataId,
    obj,
    direction,
    anchorId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
    dataId: string;
    obj: ChatRoleEnum;
    direction: 'before' | 'after';
    anchorId: string;
  } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted });
    const normalizedAnchorId = this.tryNormalizeId(anchorId);
    if (scope === null || dataId.length === 0 || normalizedAnchorId === null) {
      return null;
    }

    let query = executor
      .selectFrom(ChatItemTableName)
      .select('_id')
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('data_id_hash', '=', hashStr(dataId))
      .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
      .where('obj', '=', validObj)
      .where('_id', direction === 'before' ? '<' : '>', normalizedAnchorId);
    if (!scope.includeDeleted) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query
      .orderBy('_id', direction === 'before' ? 'desc' : 'asc')
      .limit(1)
      .executeTakeFirst();

    return row?._id ?? null;
  }

  async existsInIdDirection({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    obj,
    direction,
    anchorId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
    obj?: ChatRoleEnum;
    direction: 'before' | 'after';
    anchorId: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted });
    const normalizedAnchorId = this.tryNormalizeId(anchorId);
    if (scope === null || normalizedAnchorId === null) {
      return false;
    }

    let query = executor
      .selectFrom(ChatItemTableName)
      .select('_id')
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where(READABLE_CHAT_ITEM_SQL)
      .where('_id', direction === 'before' ? '<' : '>', normalizedAnchorId);
    if (validObj !== undefined) query = query.where('obj', '=', validObj);
    if (!scope.includeDeleted) query = query.where('delete_time', 'is', null);
    const row = await query.limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async listByDataIds({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    dataIds,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      dataIds: readonly string[];
      fields: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scope === null) {
      return [];
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const collected: ChatItemProjectedDTO[] = [];
    const chatIdBuf = Buffer.from(scope.chatId, 'utf8');
    for (const chunk of this.chunkBatch(uniqueDataIds, DATA_ID_LOOKUP_CHUNK_SIZE)) {
      const mappedRows = await this.selectProjectedRows(executor, fieldSpec, (qb) => {
        let q = qb
          .where('source_type', '=', scope.sourceType)
          .where('app_id', '=', scope.appId)
          .where('chat_id', '=', chatIdBuf)
          .where((eb: ExpressionBuilder<ChatItemDatabase, typeof ChatItemTableName>) =>
            eb.or(
              chunk.map((dataId) =>
                eb.and([
                  eb('data_id_hash', '=', hashStr(dataId)),
                  sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`
                ])
              )
            )
          );
        if (scope.teamId !== undefined) q = q.where('team_id', '=', scope.teamId);
        if (scope.tmbId !== undefined) q = q.where('tmb_id', '=', scope.tmbId);
        if (!scope.includeDeleted) q = q.where('delete_time', 'is', null);
        return q;
      });
      collected.push(...this.parseList(mappedRows, ChatItemProjectedReadSchema));
    }

    collected.sort((a, b) => compareOceanBaseUtf8(a._id, b._id));
    return collected;
  }

  async listWorkflowBuilderTaskReferenceItems({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    referenceDataIds,
    toolFunctionNames,
    taskId,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId: string;
    tmbId: string;
    referenceDataIds: readonly string[];
    toolFunctionNames: readonly string[];
    taskId: string;
    fields: readonly ChatItemSelectableField[];
  } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const fieldSpec = validateSelectableFields(fields);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scope === null) {
      return [];
    }

    const uniqueReferenceIds = dedupeNonEmptyStrings(referenceDataIds);
    const uniqueToolNames = dedupeNonEmptyStrings(toolFunctionNames);
    const matchToolRef = uniqueToolNames.length > 0 && taskId.length > 0;
    if (uniqueReferenceIds.length === 0 && !matchToolRef) {
      return [];
    }

    const selectCols = new Set<keyof ChatItemOceanBaseRow>(fieldSpec.columns);
    if (uniqueReferenceIds.length > 0) {
      selectCols.add('data_id');
    }
    if (matchToolRef) {
      selectCols.add('data_id');
      selectCols.add('obj');
      selectCols.add('value');
    }
    const selectList = appendProjectedJsonTypeSelects([...selectCols], fieldSpec);

    const refIdSet = new Set(uniqueReferenceIds);
    const toolNameSet = new Set(uniqueToolNames);
    const taskIdPattern = matchToolRef
      ? new RegExp(`"taskId"\\s*:\\s*"${replaceRegChars(taskId)}"`)
      : undefined;

    const matchedById = new Map<string, Record<string, unknown>>();
    const collectRows = (rows: Record<string, unknown>[]) => {
      for (const row of rows) {
        const id = String(row._id);
        if (matchedById.has(id)) continue;
        const isRefHit = typeof row.data_id === 'string' && refIdSet.has(row.data_id);
        let isToolHit = false;
        if (
          !isRefHit &&
          matchToolRef &&
          row.obj === ChatRoleEnum.AI &&
          taskIdPattern !== undefined
        ) {
          const val = parseOceanBaseJsonColumn(row.value);
          if (Array.isArray(val)) {
            isToolHit = val.some(
              (entry) =>
                isPlainRecord(entry) &&
                Array.isArray(entry.tools) &&
                entry.tools.some(
                  (tool) =>
                    isPlainRecord(tool) &&
                    typeof tool.functionName === 'string' &&
                    toolNameSet.has(tool.functionName) &&
                    typeof tool.response === 'string' &&
                    taskIdPattern.test(tool.response)
                )
            );
          }
        }
        if (isRefHit || isToolHit) {
          matchedById.set(id, mapProjectedRow(row, fieldSpec.validFields));
        }
      }
    };

    const chatIdBuf = Buffer.from(scope.chatId, 'utf8');
    if (uniqueReferenceIds.length > 0) {
      for (const chunk of this.chunkBatch(uniqueReferenceIds, DATA_ID_LOOKUP_CHUNK_SIZE)) {
        const rows = (await executor
          .selectFrom(ChatItemTableName)
          .select(selectList)
          .where('source_type', '=', scope.sourceType)
          .where('app_id', '=', scope.appId)
          .where('chat_id', '=', chatIdBuf)
          .where('team_id', '=', scope.teamId!)
          .where('tmb_id', '=', scope.tmbId!)
          .where('delete_time', 'is', null)
          .where((eb) =>
            eb.or(
              chunk.map((dataId) =>
                eb.and([
                  eb('data_id_hash', '=', hashStr(dataId)),
                  sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`
                ])
              )
            )
          )
          .orderBy('_id', 'asc')
          .execute()) as Record<string, unknown>[];
        collectRows(rows);
      }
    }

    if (matchToolRef) {
      const rows = (await executor
        .selectFrom(ChatItemTableName)
        .select(selectList)
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', chatIdBuf)
        .where('team_id', '=', scope.teamId!)
        .where('tmb_id', '=', scope.tmbId!)
        .where('delete_time', 'is', null)
        .where('obj', '=', ChatRoleEnum.AI)
        .orderBy('_id', 'asc')
        .execute()) as Record<string, unknown>[];
      collectRows(rows);
    }

    const sorted = [...matchedById.values()].sort((a, b) =>
      compareOceanBaseUtf8(String(a._id), String(b._id))
    );
    return this.parseList(sorted, ChatItemProjectedReadSchema);
  }

  async finalizePreparedItem({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    data,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    obj: ChatRoleEnum;
    data: FinalizeChatItemWriteInput;
  } & DbWriteOptions): Promise<string | null> {
    const writeTx = this.prepareWriteTx(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const validObj = ChatItemRoleSchema.parse(obj);
    const parsedData = FinalizeChatItemWriteSchema.parse(data);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const updateSet: Record<string, unknown> = {};
    if (parsedData.dataId !== undefined) updateSet.data_id = sqlOceanBaseUtf8Bin(parsedData.dataId);
    if (parsedData.hideInUI !== undefined) updateSet.hide_in_ui = parsedData.hideInUI ? 1 : 0;
    if (parsedData.value !== undefined) {
      updateSet.value = sqlOceanBaseJson(parsedData.value);
      Object.assign(updateSet, computeValueFlags(parsedData.value));
    }
    if (parsedData.memories !== undefined)
      updateSet.memories = sqlOceanBaseJson(parsedData.memories);
    if (parsedData.errorMsg !== undefined) {
      updateSet.error_msg = sqlOceanBaseUtf8Bin(parsedData.errorMsg);
    }
    if (parsedData.durationSeconds !== undefined) {
      updateSet.duration_seconds = parsedData.durationSeconds;
    }
    if (parsedData.citeCollectionIds !== undefined) {
      updateSet.cite_collection_ids = sqlOceanBaseJson(parsedData.citeCollectionIds);
    }
    if (parsedData.userGoodFeedback !== undefined) {
      Object.assign(
        updateSet,
        encodeThreeStateFeedback(
          parsedData.userGoodFeedback,
          'user_good_feedback',
          'user_good_feedback_is_null'
        )
      );
    }
    if (parsedData.userBadFeedback !== undefined) {
      Object.assign(
        updateSet,
        encodeThreeStateFeedback(
          parsedData.userBadFeedback,
          'user_bad_feedback',
          'user_bad_feedback_is_null'
        )
      );
    }
    if (parsedData.customFeedbacks !== undefined) {
      updateSet.custom_feedbacks = sqlOceanBaseJson(parsedData.customFeedbacks);
    }
    if (parsedData.adminFeedback !== undefined) {
      updateSet.admin_feedback = sqlOceanBaseJson(parsedData.adminFeedback);
    }
    if (parsedData.isFeedbackRead !== undefined) {
      updateSet.is_feedback_read = parsedData.isFeedbackRead ? 1 : 0;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select('_id')
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
        .where('data_id_hash', '=', hashStr(dataId))
        .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
        .where('obj', '=', validObj)
        .orderBy('_id', 'asc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return null;
      }
      if (Object.keys(updateSet).length > 0) {
        await exec
          .updateTable(ChatItemTableName)
          .set(updateSet as UpdateObject<ChatItemDatabase, typeof ChatItemTableName>)
          .where('_id', '=', existing._id)
          .executeTakeFirst();
      }
      return existing._id;
    });
  }

  private async updateSingleByDataId(
    {
      sourceType,
      sourceId,
      chatId,
      dataId,
      writeTx
    }: ChatItemChatScope & {
      dataId: string;
      writeTx: ReturnType<OceanBaseChatItemRepository['prepareWriteTx']>;
    },
    updateSet: UpdateObject<ChatItemDatabase, typeof ChatItemTableName>
  ): Promise<boolean> {
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }
    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select('_id')
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
        .where('data_id_hash', '=', hashStr(dataId))
        .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
        .where('obj', '=', ChatRoleEnum.AI)
        .orderBy('_id', 'asc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }
      await exec
        .updateTable(ChatItemTableName)
        .set(updateSet)
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async setAiErrorMsg({
    sourceType,
    sourceId,
    chatId,
    dataId,
    errorMsg,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    errorMsg: string;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const validErrorMsg = z.string().parse(errorMsg);
    return this.updateSingleByDataId(
      { sourceType, sourceId, chatId, dataId, writeTx },
      { error_msg: sqlOceanBaseUtf8Bin(validErrorMsg) }
    );
  }

  async updateInteractiveAiItem({
    id,
    expectedVersion,
    data,
    tx
  }: {
    id: string;
    expectedVersion: number | null;
    data: UpdateInteractiveChatItemWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validExpectedVersion = NonNegativeIntSchema.nullable().parse(expectedVersion);
    const parsedData = UpdateInteractiveChatItemWriteSchema.parse(data);
    const itemId = this.tryNormalizeId(id);
    if (itemId === null) {
      return false;
    }

    const flags = computeValueFlags(parsedData.value);
    const updateSet: UpdateObject<ChatItemDatabase, typeof ChatItemTableName> = {
      value: sqlOceanBaseJson(parsedData.value),
      duration_seconds: parsedData.durationSeconds,
      ...flags,
      ...(parsedData.customFeedbacks !== undefined
        ? { custom_feedbacks: sqlOceanBaseJson(parsedData.customFeedbacks) }
        : {}),
      ...(parsedData.citeCollectionIds !== undefined
        ? { cite_collection_ids: sqlOceanBaseJson(parsedData.citeCollectionIds) }
        : {}),
      ...(parsedData.memories !== undefined
        ? { memories: sqlOceanBaseJson(parsedData.memories) }
        : {}),
      version: validExpectedVersion !== null ? sql`version + 1` : 1
    };

    let query = executor.updateTable(ChatItemTableName).set(updateSet).where('_id', '=', itemId);
    query =
      validExpectedVersion !== null
        ? query.where('version', '=', validExpectedVersion)
        : query.where('version', 'is', null);

    const res = await query.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async patchValueInteractiveEntries({
    id,
    updates,
    tx
  }: {
    id: string;
    updates: readonly ChatItemInteractiveEntryPatch[];
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedUpdates = updates.map((entry) => ChatItemInteractiveEntryPatchSchema.parse(entry));
    const itemId = this.tryNormalizeId(id);
    if (itemId === null || parsedUpdates.length === 0) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select(['_id', 'value'])
        .where('_id', '=', itemId)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const parsedValue = parseOceanBaseJsonColumn(existing.value);
      const nextValue: unknown[] = Array.isArray(parsedValue) ? [...parsedValue] : [];
      for (const entry of parsedUpdates) {
        if (entry.interactive === null) {
          // 对齐 Mongo $unset：越界下标或非对象元素均为 no-op，不得填充 null 或覆写为 {}。
          if (entry.index >= nextValue.length || !isPlainRecord(nextValue[entry.index])) {
            continue;
          }
          const current = nextValue[entry.index];
          if (!isPlainRecord(current)) continue;
          const obj = { ...current };
          delete obj.interactive;
          nextValue[entry.index] = obj;
          continue;
        }
        while (nextValue.length <= entry.index) {
          nextValue.push(null);
        }
        const current = nextValue[entry.index];
        const obj = isPlainRecord(current) ? { ...current } : {};
        obj.interactive = entry.interactive;
        nextValue[entry.index] = obj;
      }

      await exec
        .updateTable(ChatItemTableName)
        .set({
          value: sqlOceanBaseJson(nextValue),
          ...computeValueFlags(nextValue)
        })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async updateInteractiveCardStatus({
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    interruptIds,
    fromStatus,
    toStatus,
    tx
  }: ChatItemChatScope & {
    aiChatItemDataId: string;
    interruptIds: readonly string[];
    fromStatus: InteractiveCardStatus;
    toStatus: InteractiveCardStatus;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateInteractiveCardStatusWriteSchema.parse({
      interruptIds,
      fromStatus,
      toStatus
    });
    const scope = this.resolveChatScope({ sourceType, sourceId, chatId, includeDeleted: false });
    const uniqueInterruptIds = dedupeNonEmptyStrings(parsed.interruptIds);
    if (scope === null || aiChatItemDataId.length === 0 || uniqueInterruptIds.length === 0) {
      return false;
    }
    const interruptSet = new Set(uniqueInterruptIds);

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select(['_id', 'value'])
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where('data_id_hash', '=', hashStr(aiChatItemDataId))
        .where(
          sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(aiChatItemDataId)}`
        )
        .where('obj', '=', ChatRoleEnum.AI)
        .where('delete_time', 'is', null)
        .orderBy('_id', 'asc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const rawValue = parseOceanBaseJsonColumn(existing.value);
      let changed = false;
      if (Array.isArray(rawValue)) {
        const nextValue = rawValue.map((entry) => {
          if (
            isPlainRecord(entry) &&
            isPlainRecord(entry.interactive) &&
            typeof entry.interactive.interruptId === 'string' &&
            interruptSet.has(entry.interactive.interruptId) &&
            entry.interactive.status === parsed.fromStatus
          ) {
            changed = true;
            return {
              ...entry,
              interactive: {
                ...entry.interactive,
                status: parsed.toStatus
              }
            };
          }
          return entry;
        });
        if (changed) {
          await exec
            .updateTable(ChatItemTableName)
            .set({
              value: sqlOceanBaseJson(nextValue),
              ...computeValueFlags(nextValue)
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst();
        }
      }
      // 与 Mongo matchedCount > 0 对齐：命中活跃目标 AI 消息即返回 true。
      return true;
    });
  }

  async updateAdminFeedback({
    sourceType,
    sourceId,
    chatId,
    dataId,
    adminFeedback,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    adminFeedback: AdminFbkType;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedFeedback = AdminFbkSchema.parse(adminFeedback);
    return this.updateSingleByDataId(
      { sourceType, sourceId, chatId, dataId, writeTx },
      { admin_feedback: sqlOceanBaseJson(omitUndefinedFields(parsedFeedback)) }
    );
  }

  async updateUserFeedback({
    sourceType,
    sourceId,
    chatId,
    dataId,
    userGoodFeedback,
    userBadFeedback,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    userGoodFeedback?: string | null;
    userBadFeedback?: string | null;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateUserFeedbackWriteSchema.parse({
      userGoodFeedback,
      userBadFeedback
    });
    return this.updateSingleByDataId(
      { sourceType, sourceId, chatId, dataId, writeTx },
      {
        ...encodeThreeStateFeedback(
          parsed.userGoodFeedback,
          'user_good_feedback',
          'user_good_feedback_is_null'
        ),
        ...encodeThreeStateFeedback(
          parsed.userBadFeedback,
          'user_bad_feedback',
          'user_bad_feedback_is_null'
        )
      }
    );
  }

  async updateFeedbackReadStatus({
    sourceType,
    sourceId,
    chatId,
    dataId,
    isRead,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    isRead: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const validIsRead = z.boolean().parse(isRead);
    return this.updateSingleByDataId(
      { sourceType, sourceId, chatId, dataId, writeTx },
      { is_feedback_read: validIsRead ? 1 : 0 }
    );
  }

  async removeCustomFeedbackAtIndex({
    sourceType,
    sourceId,
    chatId,
    dataId,
    index,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    index: number;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const validIndex = NonNegativeIntSchema.parse(index);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select(['_id', 'custom_feedbacks'])
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
        .where('data_id_hash', '=', hashStr(dataId))
        .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
        .where('obj', '=', ChatRoleEnum.AI)
        .where(sql<SqlBool>`JSON_TYPE(custom_feedbacks) = 'ARRAY'`)
        .orderBy('_id', 'asc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const raw = parseOceanBaseJsonColumn(existing.custom_feedbacks);
      if (!Array.isArray(raw)) {
        return false;
      }
      const next = raw.filter((elem, idx) => idx !== validIndex && elem !== null);
      await exec
        .updateTable(ChatItemTableName)
        .set({ custom_feedbacks: sqlOceanBaseJson(next) })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async listActiveWorkflowBuilderVersionItems({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    limit,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId?: string;
    tmbId: string;
    limit?: number;
  } & DbReadOptions): Promise<ChatItemWorkflowBuilderVersionItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scope === null) {
      return [];
    }

    let query = executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'data_id', 'value'])
      .where('source_type', '=', scope.sourceType)
      .where('app_id', '=', scope.appId)
      .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
      .where('tmb_id', '=', scope.tmbId!)
      .where('obj', '=', ChatRoleEnum.AI)
      .where('has_workflow_builder_version', '=', 1)
      .where('delete_time', 'is', null);
    if (scope.teamId !== undefined) query = query.where('team_id', '=', scope.teamId);
    query = query.orderBy('_id', 'desc');
    const truncatedLimit =
      limit !== undefined && Number.isFinite(limit) ? Math.trunc(limit) : undefined;
    if (truncatedLimit !== undefined && truncatedLimit > 0) {
      const limitBig = BigInt(truncatedLimit);
      const clampedLimit = limitBig > OCEANBASE_INT64_MAX ? OCEANBASE_INT64_MAX : limitBig;
      query = query.limit(
        clampedLimit <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(clampedLimit)
          : sql<number>`${sql.raw(clampedLimit.toString())}`
      );
    }

    const rows = await query.execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        dataId: row.data_id,
        value: parseOceanBaseJsonColumn(row.value)
      })),
      ChatItemWorkflowBuilderVersionItemReadSchema
    );
  }

  async prependWorkflowBuilderVersionIfAbsent({
    sourceType,
    sourceId,
    chatId,
    tmbId,
    dataId,
    version,
    tx
  }: ChatItemChatScope & {
    tmbId: string;
    dataId: string;
    version: WorkflowBuilderVersion;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedVersion = WorkflowBuilderVersionSchema.parse(version);
    const scope = this.resolveChatScope({
      sourceType,
      sourceId,
      chatId,
      tmbId,
      includeDeleted: false
    });
    if (scope === null || dataId.length === 0) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select(['_id', 'value', 'has_workflow_builder_version'])
        .where('source_type', '=', scope.sourceType)
        .where('app_id', '=', scope.appId)
        .where('chat_id', '=', Buffer.from(scope.chatId, 'utf8'))
        .where('tmb_id', '=', scope.tmbId!)
        .where('data_id_hash', '=', hashStr(dataId))
        .where(sql<SqlBool>`CAST(${sql.ref('data_id')} AS BINARY) = ${sqlOceanBaseBinary(dataId)}`)
        .where('obj', '=', ChatRoleEnum.AI)
        .where('delete_time', 'is', null)
        .orderBy('_id', 'asc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const parsedValue = parseOceanBaseJsonColumn(existing.value);
      if (
        Array.isArray(parsedValue) &&
        parsedValue.some(
          (entry) =>
            isPlainRecord(entry) &&
            Object.hasOwn(entry, 'workflowBuilderVersion') &&
            entry.workflowBuilderVersion !== undefined
        )
      ) {
        return false;
      }

      const nextValue = [
        { workflowBuilderVersion: parsedVersion },
        ...(Array.isArray(parsedValue) ? parsedValue : [])
      ];
      await exec
        .updateTable(ChatItemTableName)
        .set({
          value: sqlOceanBaseJson(nextValue),
          ...computeValueFlags(nextValue)
        })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async commitWorkflowBuilderVersionApplied({
    id,
    checksum,
    appliedVersion,
    tx
  }: {
    id: string;
    checksum: string;
    appliedVersion: WorkflowBuilderVersion;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedVersion = WorkflowBuilderVersionSchema.parse(appliedVersion);
    const itemId = this.tryNormalizeId(id);
    if (itemId === null || checksum.length === 0) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatItemTableName)
        .select(['_id', 'value'])
        .where('_id', '=', itemId)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const parsedValue = parseOceanBaseJsonColumn(existing.value);
      if (!Array.isArray(parsedValue)) {
        return false;
      }
      const canApply = parsedValue.some(
        (entry) =>
          isPlainRecord(entry) &&
          isPlainRecord(entry.workflowBuilderVersion) &&
          entry.workflowBuilderVersion.checksum === checksum &&
          (!Object.hasOwn(entry.workflowBuilderVersion, 'appliedAt') ||
            entry.workflowBuilderVersion.appliedAt === undefined)
      );
      if (!canApply) {
        return false;
      }

      let changed = false;
      const nextValue = parsedValue.map((entry) => {
        if (
          isPlainRecord(entry) &&
          isPlainRecord(entry.workflowBuilderVersion) &&
          entry.workflowBuilderVersion.checksum === checksum
        ) {
          if (!isDeepStrictEqual(entry.workflowBuilderVersion, parsedVersion)) {
            changed = true;
          }
          return {
            ...entry,
            workflowBuilderVersion: parsedVersion
          };
        }
        return entry;
      });
      if (!changed) {
        return false;
      }

      await exec
        .updateTable(ChatItemTableName)
        .set({
          value: sqlOceanBaseJson(nextValue),
          ...computeValueFlags(nextValue)
        })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async listFeedbackDataIds({
    sourceType,
    sourceId,
    chatId,
    feedbackType,
    unreadOnly = false,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    feedbackType: ChatItemFeedbackFilterType;
    unreadOnly?: boolean;
  } & DbReadOptions): Promise<{ total: number; dataIds: string[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const validFeedbackType = ChatItemFeedbackFilterTypeSchema.parse(feedbackType);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return { total: 0, dataIds: [] };
    }

    let query = executor
      .selectFrom(ChatItemTableName)
      .select(['_id', 'data_id'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('obj', '=', ChatRoleEnum.AI);

    if (unreadOnly) {
      query = query.where(sql<SqlBool>`COALESCE(is_feedback_read, 0) != 1`);
    }

    if (validFeedbackType === 'good') {
      query = query.where('user_good_feedback', 'is not', null);
    } else if (validFeedbackType === 'bad') {
      query = query.where('user_bad_feedback', 'is not', null);
    } else {
      query = query.where((eb) =>
        eb.or([eb('user_good_feedback', 'is not', null), eb('user_bad_feedback', 'is not', null)])
      );
    }

    const rows = await query.orderBy('_id', 'asc').execute();
    const dataIds = rows
      .map((row) => row.data_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return { total: rows.length, dataIds };
  }

  async aggregateFeedbackStats({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatItemChatScope & DbReadOptions): Promise<ChatItemFeedbackStatsDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return { ...EMPTY_FEEDBACK_STATS };
    }

    const row = await executor
      .selectFrom(ChatItemTableName)
      .select([
        sql<
          number | string | null
        >`SUM(CASE WHEN user_good_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as('goodFeedbackCount'),
        sql<
          number | string | null
        >`SUM(CASE WHEN user_bad_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as('badFeedbackCount'),
        sql<
          number | string | null
        >`SUM(CASE WHEN COALESCE(is_feedback_read, 0) != 1 AND user_good_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as(
          'unreadGoodFeedbackCount'
        ),
        sql<
          number | string | null
        >`SUM(CASE WHEN COALESCE(is_feedback_read, 0) != 1 AND user_bad_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as(
          'unreadBadFeedbackCount'
        )
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('obj', '=', ChatRoleEnum.AI)
      .executeTakeFirst();

    if (row === undefined || row.goodFeedbackCount === null) {
      return { ...EMPTY_FEEDBACK_STATS };
    }

    return this.parseRow(
      {
        goodFeedbackCount: Number(row.goodFeedbackCount ?? 0),
        badFeedbackCount: Number(row.badFeedbackCount ?? 0),
        unreadGoodFeedbackCount: Number(row.unreadGoodFeedbackCount ?? 0),
        unreadBadFeedbackCount: Number(row.unreadBadFeedbackCount ?? 0)
      },
      ChatItemFeedbackStatsReadSchema
    );
  }

  async areCollectionsCitedInLatestAiItems({
    sourceType,
    sourceId,
    chatId,
    collectionIds,
    limit = DEFAULT_CITED_COLLECTION_WINDOW_LIMIT,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    collectionIds: readonly string[];
    limit?: number;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(
        `areCollectionsCitedInLatestAiItems limit must be a positive integer, got ${limit}`
      );
    }

    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }

    const limitBig = BigInt(limit);
    const clampedLimit = limitBig > OCEANBASE_INT64_MAX ? OCEANBASE_INT64_MAX : limitBig;
    const rows = await executor
      .selectFrom(ChatItemTableName)
      .select('cite_collection_ids')
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('obj', '=', ChatRoleEnum.AI)
      .orderBy('_id', 'desc')
      .limit(
        clampedLimit <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(clampedLimit)
          : sql<number>`${sql.raw(clampedLimit.toString())}`
      )
      .execute();

    const citedSet = new Set<string>();
    for (const row of rows) {
      const parsed = parseOceanBaseJsonColumn(row.cite_collection_ids);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          citedSet.add(String(id));
        }
      }
    }
    // 对齐 Mongo `$unwind: '$citeCollectionIds'`：无任何引用条目时返回 false（即便目标数组为空）。
    if (citedSet.size === 0) {
      return false;
    }
    return collectionIds.every((id) => citedSet.has(String(id)));
  }

  async aggregateAppLogPageStats({
    sourceType,
    sourceId,
    chatIds,
    tx,
    useReadReplica
  }: ChatItemSourceScope & {
    chatIds: readonly string[];
  } & DbReadOptions): Promise<Map<string, ChatItemAppLogPageStatsDTO>> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const statsMap = new Map<string, ChatItemAppLogPageStatsDTO>();
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)) {
      const chatIdInExpr = sqlOceanBaseVarbinaryIn('chat_id', chunk);
      const rows = await executor
        .selectFrom(ChatItemTableName)
        .select([
          'chat_id',
          sql<number | string>`COUNT(*)`.as('messageCount'),
          sql<
            number | string | null
          >`SUM(CASE WHEN obj = 'AI' THEN COALESCE(duration_seconds, 0) ELSE 0 END)`.as(
            'totalResponseTime'
          ),
          sql<number | string | null>`SUM(CASE WHEN obj = 'AI' THEN 1 ELSE 0 END)`.as(
            'aiMessageCount'
          ),
          sql<number | string | null>`SUM(${sqlAdminFeedbackIsTruthy()})`.as('adminMark'),
          sql<
            number | string | null
          >`SUM(CASE WHEN user_good_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as('goodFeedback'),
          sql<
            number | string | null
          >`SUM(CASE WHEN user_bad_feedback IS NOT NULL THEN 1 ELSE 0 END)`.as('badFeedback'),
          sql<
            number | string | null
          >`SUM(CASE WHEN JSON_TYPE(custom_feedbacks) = 'ARRAY' THEN JSON_LENGTH(custom_feedbacks) ELSE 0 END)`.as(
            'customFeedback'
          )
        ])
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where(chatIdInExpr)
        // chat_id 为 VARBINARY（NO-PAD），直接 GROUP BY 即可区分尾空格。
        .groupBy(['chat_id'])
        .execute();

      const legacyRows = (await executor
        .selectFrom(ChatItemTableName)
        .select(
          appendProjectedJsonTypeSelects(['chat_id', 'response_data'], {
            includeResponseDataType: true,
            includeAdminFeedbackType: false
          })
        )
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('response_data', 'is not', null)
        .where(chatIdInExpr)
        .execute()) as Array<{
        chat_id: Buffer | string;
        response_data: unknown;
        response_data_json_type?: string | null;
      }>;

      const legacyPointsByChat = new Map<string, number>();
      for (const row of legacyRows) {
        const chatIdStr = String(parseOceanBaseUtf8Binary(row.chat_id));
        const pts = sumFiniteResponseDataPoints(row.response_data, row.response_data_json_type);
        if (pts !== 0) {
          legacyPointsByChat.set(chatIdStr, (legacyPointsByChat.get(chatIdStr) ?? 0) + pts);
        }
      }

      for (const parsed of this.parseList(
        rows.map((row) => {
          const chatIdStr = String(parseOceanBaseUtf8Binary(row.chat_id));
          return {
            _id: chatIdStr,
            messageCount: Number(row.messageCount ?? 0),
            totalResponseTime: Number(row.totalResponseTime ?? 0),
            aiMessageCount: Number(row.aiMessageCount ?? 0),
            adminMark: Number(row.adminMark ?? 0),
            goodFeedback: Number(row.goodFeedback ?? 0),
            badFeedback: Number(row.badFeedback ?? 0),
            customFeedback: Number(row.customFeedback ?? 0),
            totalPointsFromChatItem: legacyPointsByChat.get(chatIdStr) ?? 0
          };
        }),
        ChatItemAppLogPageStatsRowSchema
      )) {
        statsMap.set(parsed._id, parsed);
      }
    }

    return statsMap;
  }

  async aggregateAppLogExportStats({
    sourceType,
    sourceId,
    chatIds,
    needResponseTime,
    needPoints,
    needFeedback,
    needCustomFeedback,
    needAnnotated,
    tx,
    useReadReplica
  }: ChatItemSourceScope & {
    chatIds: readonly string[];
    needResponseTime: boolean;
    needPoints: boolean;
    needFeedback: boolean;
    needCustomFeedback: boolean;
    needAnnotated: boolean;
  } & DbReadOptions): Promise<Map<string, ChatItemAppLogExportStatsDTO>> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const cols: Array<keyof ChatItemOceanBaseRow> = ['_id', 'chat_id', 'value'];
    if (needResponseTime) {
      cols.push('obj', 'duration_seconds');
    }
    if (needPoints) {
      cols.push('response_data');
    }
    if (needFeedback) {
      cols.push(
        'user_good_feedback',
        'user_good_feedback_is_null',
        'user_bad_feedback',
        'user_bad_feedback_is_null'
      );
    }
    if (needCustomFeedback) {
      cols.push('custom_feedbacks');
    }
    if (needAnnotated) {
      cols.push('admin_feedback');
    }

    const selectList = appendProjectedJsonTypeSelects(cols, {
      includeResponseDataType: needPoints,
      includeAdminFeedbackType: needAnnotated
    });

    const statsMap = new Map<string, ChatItemAppLogExportStatsDTO>();
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)) {
      const rows = (await executor
        .selectFrom(ChatItemTableName)
        .select(selectList)
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where(sqlOceanBaseVarbinaryIn('chat_id', chunk))
        .orderBy('_id', 'asc')
        .execute()) as Record<string, unknown>[];

      type Bucket = {
        _id: string;
        messageCount: number;
        totalResponseTime: number;
        aiMessageCount: number;
        totalPointsFromChatItem: number;
        chatDetails: Array<{ id: string; value: unknown }>;
        userGoodFeedbackItems: Array<{ _id: string; userGoodFeedback: unknown }>;
        userBadFeedbackItems: Array<{ _id: string; userBadFeedback: unknown }>;
        customFeedbackItems: Array<{ _id: string; customFeedbacks: unknown }>;
        markItems: Array<{ _id: string; adminFeedback: unknown }>;
      };
      const buckets = new Map<string, Bucket>();

      for (const row of rows) {
        const chatId = String(parseOceanBaseUtf8Binary(row.chat_id));
        let bucket = buckets.get(chatId);
        if (bucket === undefined) {
          bucket = {
            _id: chatId,
            messageCount: 0,
            totalResponseTime: 0,
            aiMessageCount: 0,
            totalPointsFromChatItem: 0,
            chatDetails: [],
            userGoodFeedbackItems: [],
            userBadFeedbackItems: [],
            customFeedbackItems: [],
            markItems: []
          };
          buckets.set(chatId, bucket);
        }

        const itemId = String(row._id);
        bucket.messageCount += 1;
        bucket.chatDetails.push({ id: itemId, value: parseOceanBaseJsonColumn(row.value) });
        if (needResponseTime && row.obj === ChatRoleEnum.AI) {
          bucket.aiMessageCount += 1;
          bucket.totalResponseTime +=
            row.duration_seconds !== null && row.duration_seconds !== undefined
              ? Number(row.duration_seconds)
              : 0;
        }
        if (needPoints && row.response_data !== null && row.response_data !== undefined) {
          bucket.totalPointsFromChatItem += sumFiniteResponseDataPoints(
            row.response_data,
            row.response_data_json_type
          );
        }
        if (needFeedback) {
          const good = decodeOceanBaseThreeStateString(
            row.user_good_feedback,
            row.user_good_feedback_is_null
          );
          if (good !== null && good !== undefined) {
            bucket.userGoodFeedbackItems.push({ _id: itemId, userGoodFeedback: good });
          }
          const bad = decodeOceanBaseThreeStateString(
            row.user_bad_feedback,
            row.user_bad_feedback_is_null
          );
          if (bad !== null && bad !== undefined) {
            bucket.userBadFeedbackItems.push({ _id: itemId, userBadFeedback: bad });
          }
        }
        if (needCustomFeedback) {
          const cf = parseOceanBaseJsonColumn(row.custom_feedbacks);
          if (Array.isArray(cf) && cf.length > 0) {
            bucket.customFeedbackItems.push({ _id: itemId, customFeedbacks: cf });
          }
        }
        if (needAnnotated) {
          const af = decodeOceanBaseThreeStateJson(
            row.admin_feedback,
            row.admin_feedback_json_type
          );
          // 对齐 Mongo `$filter` + `$ifNull`：仅排除缺失/null/false/0，保留空串与 JSON 语法字符串。
          if (isAdminFeedbackTruthy(af)) {
            bucket.markItems.push({ _id: itemId, adminFeedback: af });
          }
        }
      }

      const rawResults = [...buckets.values()].map((b) => ({
        _id: b._id,
        messageCount: b.messageCount,
        chatDetails: b.chatDetails.slice(-100),
        ...(needResponseTime
          ? { totalResponseTime: b.totalResponseTime, aiMessageCount: b.aiMessageCount }
          : {}),
        ...(needPoints ? { totalPointsFromChatItem: b.totalPointsFromChatItem } : {}),
        ...(needFeedback
          ? {
              userGoodFeedbackItems: b.userGoodFeedbackItems,
              userBadFeedbackItems: b.userBadFeedbackItems
            }
          : {}),
        ...(needCustomFeedback ? { customFeedbackItems: b.customFeedbackItems } : {}),
        ...(needAnnotated ? { markItems: b.markItems } : {})
      }));

      for (const parsed of this.parseList(rawResults, ChatItemAppLogExportStatsRowSchema)) {
        statsMap.set(parsed._id, parsed);
      }
    }

    return statsMap;
  }
}
