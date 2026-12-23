import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ChatSettingQuickAppDeleteImpactReadSchema,
  ChatSettingReadSchema,
  ChatSettingSelectedToolsReadSchema,
  CreateChatSettingWriteSchema,
  UpdateChatSettingWriteSchema,
  type ChatSettingDTO,
  type ChatSettingQuickAppDeleteImpactDTO,
  type ChatSettingRepository,
  type ChatSettingSelectedToolsDTO,
  type CreateChatSettingWriteInput,
  type UpdateChatSettingWriteInput
} from '../repo.type';
import { chatSettingMongoCollection, type ChatSettingMongoDoc } from './schema';

const CHAT_SETTING_PROJECTION = {
  _id: 1,
  teamId: 1,
  appId: 1,
  enableHome: 1,
  slogan: 1,
  dialogTips: 1,
  selectedTools: 1,
  homeTabTitle: 1,
  wideLogoUrl: 1,
  squareLogoUrl: 1,
  quickAppIds: 1,
  favouriteTags: 1
} as const;

const CHAT_SETTING_SELECTED_TOOLS_PROJECTION = {
  _id: 1,
  selectedTools: 1
} as const;

const CHAT_SETTING_ID_PROJECTION = {
  _id: 1
} as const;

/** ChatSetting 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoChatSettingRepository
  extends MongoRepositoryBase<ChatSettingMongoDoc, typeof ChatSettingReadSchema>
  implements ChatSettingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatSettingMongoCollection,
      readSchema: ChatSettingReadSchema,
      runtime
    });
  }

  async findByTeam({
    teamId,
    forUpdate: _forUpdate,
    tx,
    useReadReplica
  }: { teamId: string; forUpdate?: boolean } & DbReadOptions): Promise<ChatSettingDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid }, CHAT_SETTING_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findSelectedToolsByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
  } & DbReadOptions): Promise<ChatSettingSelectedToolsDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, appId: appOid }, CHAT_SETTING_SELECTED_TOOLS_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, ChatSettingSelectedToolsReadSchema);
  }

  async existsByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, appId: appOid }, CHAT_SETTING_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async create({
    data,
    tx
  }: { data: CreateChatSettingWriteInput } & DbWriteOptions): Promise<ChatSettingDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateChatSettingWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();

    return this.createOne({
      doc: {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        appId: this.oid(parsed.appId),
        enableHome: parsed.enableHome,
        ...(parsed.slogan !== undefined ? { slogan: parsed.slogan } : {}),
        ...(parsed.dialogTips !== undefined ? { dialogTips: parsed.dialogTips } : {}),
        selectedTools: parsed.selectedTools,
        ...(parsed.homeTabTitle !== undefined ? { homeTabTitle: parsed.homeTabTitle } : {}),
        ...(parsed.wideLogoUrl !== undefined ? { wideLogoUrl: parsed.wideLogoUrl } : {}),
        ...(parsed.squareLogoUrl !== undefined ? { squareLogoUrl: parsed.squareLogoUrl } : {}),
        quickAppIds: parsed.quickAppIds,
        favouriteTags: parsed.favouriteTags
      },
      txOpts
    });
  }

  async updateByTeam({
    teamId,
    data,
    tx
  }: { teamId: string; data: UpdateChatSettingWriteInput } & DbWriteOptions): Promise<{
    matchedCount: number;
    modifiedCount: number;
  }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateChatSettingWriteSchema.parse(data);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const setFields: Partial<ChatSettingMongoDoc> = {
      ...(parsed.enableHome !== undefined ? { enableHome: parsed.enableHome } : {}),
      ...(parsed.slogan !== undefined ? { slogan: parsed.slogan } : {}),
      ...(parsed.dialogTips !== undefined ? { dialogTips: parsed.dialogTips } : {}),
      ...(parsed.selectedTools !== undefined ? { selectedTools: parsed.selectedTools } : {}),
      ...(parsed.homeTabTitle !== undefined ? { homeTabTitle: parsed.homeTabTitle } : {}),
      ...(parsed.wideLogoUrl !== undefined ? { wideLogoUrl: parsed.wideLogoUrl } : {}),
      ...(parsed.squareLogoUrl !== undefined ? { squareLogoUrl: parsed.squareLogoUrl } : {}),
      ...(parsed.quickAppIds !== undefined ? { quickAppIds: parsed.quickAppIds } : {}),
      ...(parsed.favouriteTags !== undefined ? { favouriteTags: parsed.favouriteTags } : {})
    };
    if (Object.keys(setFields).length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const res = await this.model.updateOne({ teamId: teamOid }, { $set: setFields }, txOpts);
    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async removeQuickAppsFromTeam({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (teamOid === null || uniqueAppIds.length === 0) {
      return 0;
    }

    // 历史脏行 quickAppIds 可能缺失或为 null；用 $type: 'array' 过滤避免 Mongo $pull 报错 16837。
    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          $and: [{ quickAppIds: { $type: 'array' } }, { quickAppIds: buildEqOrInFilter(chunk) }]
        },
        {
          $pull: {
            quickAppIds: { $in: chunk }
          }
        },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async countQuickAppsByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
  } & DbReadOptions): Promise<ChatSettingQuickAppDeleteImpactDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (teamOid === null || uniqueAppIds.length === 0) {
      return { settingCount: 0, quickAppCount: 0 };
    }

    let settingCount = 0;
    let quickAppCount = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds)) {
      const rows = await this.model.aggregate<{
        settingCount?: unknown;
        quickAppCount?: unknown;
      }>(
        [
          {
            $match: {
              teamId: teamOid,
              $and: [{ quickAppIds: { $type: 'array' } }, { quickAppIds: buildEqOrInFilter(chunk) }]
            }
          },
          {
            $project: {
              matchedAppCount: {
                $size: {
                  $filter: {
                    input: '$quickAppIds',
                    as: 'quickAppId',
                    cond: { $in: ['$$quickAppId', chunk] }
                  }
                }
              }
            }
          },
          { $match: { matchedAppCount: { $gt: 0 } } },
          {
            $group: {
              _id: null,
              settingCount: { $sum: 1 },
              quickAppCount: { $sum: '$matchedAppCount' }
            }
          }
        ],
        readOpts
      );
      settingCount += Number(rows[0]?.settingCount ?? 0);
      quickAppCount += Number(rows[0]?.quickAppCount ?? 0);
    }
    return this.parseRow(
      { settingCount, quickAppCount },
      ChatSettingQuickAppDeleteImpactReadSchema
    );
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
