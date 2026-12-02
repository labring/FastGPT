import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatInputGuideRepoToken } from '@fastgpt/dal/db/repos/chatInputGuide/repo';
import {
  DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
  type ChatInputGuideDTO,
  type ChatInputGuideRepository
} from '@fastgpt/dal/db/repos/chatInputGuide/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type ChatInputGuideServiceDeps = {
  repo?: ChatInputGuideRepository;
};

/** 对话输入引导领域服务，通过构造函数依赖注入实现单测零 Mock 隔离。 */
export class ChatInputGuideService {
  private readonly repo: ChatInputGuideRepository;

  constructor(deps: ChatInputGuideServiceDeps = {}) {
    this.repo = deps.repo ?? injectRepo(ChatInputGuideRepoToken);
  }

  /** 统计指定应用的输入引导词总数。 */
  async countTotal({
    appId,
    tx,
    useReadReplica
  }: {
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    return this.repo.countByAppId({ appId, tx, useReadReplica });
  }

  /** 分页查询指定应用的输入引导词列表及总数。 */
  async list({
    appId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ list: ChatInputGuideDTO[]; total: number }> {
    return this.repo.findPage({ appId, searchKey, offset, limit, tx, useReadReplica });
  }

  /** 查询用于输入框联想补全的引导文本列表（保留最多取前 N 条后排除空串与精确匹配项的旧语义）。 */
  async queryTexts({
    appId,
    searchKey,
    limit = DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const rows = await this.repo.findRecentByAppId({
      appId,
      searchKey,
      limit,
      tx,
      useReadReplica
    });

    return rows
      .map((item) => item.text)
      .filter(Boolean)
      .filter((item) => item !== searchKey);
  }

  /** 批量创建输入引导词，忽略重复项并返回实际新增条数。 */
  async createMany({
    appId,
    textList,
    tx
  }: {
    appId: string;
    textList: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.repo.createManyIgnoreDuplicates({
      data: {
        appId,
        textList: [...textList]
      },
      tx
    });
  }

  /** 更新指定应用下某条引导词文本。 */
  async updateText({
    id,
    appId,
    text,
    tx
  }: {
    id: string;
    appId: string;
    text: string;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    return this.repo.updateTextById({
      id,
      appId,
      data: { text },
      tx
    });
  }

  /** 按 ID 列表批量删除指定应用下的引导词。 */
  async deleteByIds({
    appId,
    ids,
    tx
  }: {
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.repo.deleteByIds({ appId, ids, tx });
  }

  /** 删除指定应用下的全部输入引导词。 */
  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    return this.repo.deleteByAppId({ appId, tx });
  }
}

export const chatInputGuideService = new ChatInputGuideService();
