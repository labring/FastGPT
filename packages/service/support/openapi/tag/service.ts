import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import type {
  OpenApiTagDomainDTO,
  OpenApiTagRepository
} from '@fastgpt/dal/db/repos/openApiTag/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { OpenApiTagType } from '@fastgpt/global/openapi/support/openapi/tag';

const toStringId = (value: unknown) => String(value ?? '');

/** 将标签名称标准化为去首尾空格后的小写形式，用于成员维度大小写不敏感判重。 */
export const normalizeOpenApiTagName = (name: string) => name.trim().toLowerCase();

const serializeOpenApiTag = (tag: OpenApiTagDomainDTO, keyCount?: number): OpenApiTagType => ({
  _id: tag._id,
  name: tag.name,
  type: tag.type,
  order: tag.order,
  createTime: tag.createTime,
  updateTime: tag.updateTime,
  ...(keyCount !== undefined && { keyCount })
});

export type CountKeysByTagIdsFn = (params: {
  teamId: string;
  tmbId: string;
  tagIds: string[];
  tx?: DbSession;
}) => Promise<Map<string, number>>;

export type UnbindTagFromOpenApisFn = (params: {
  teamId: string;
  tmbId: string;
  tagId: string;
  tx?: DbSession;
}) => Promise<void>;

export type OpenApiTagServiceDeps = {
  openApiTagRepo?: OpenApiTagRepository;
  now?: () => Date;
};

/** API Key 标签领域服务，通过构造函数注入仓储与时钟，并按需接收跨实例协同回调。 */
export class OpenApiTagService {
  private readonly openApiTagRepo: OpenApiTagRepository;
  private readonly now: () => Date;

  constructor(deps: OpenApiTagServiceDeps = {}) {
    this.openApiTagRepo = deps.openApiTagRepo ?? injectRepo(OpenApiTagRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 返回当前成员的 API Key 标签列表，传入计数回调时同步统计每个标签绑定的 Key 数量。 */
  async listTags({
    teamId,
    tmbId,
    countKeysByTagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    countKeysByTagIds?: CountKeysByTagIdsFn;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagType[]> {
    const tags = await this.openApiTagRepo.findByMember({
      teamId,
      tmbId,
      tx,
      useReadReplica
    });

    if (!countKeysByTagIds) {
      return tags.map((tag) => serializeOpenApiTag(tag));
    }

    if (tags.length === 0) {
      return [];
    }

    const keyCountMap = await countKeysByTagIds({
      teamId,
      tmbId,
      tagIds: tags.map((tag) => tag._id),
      tx
    });

    return tags.map((tag) => serializeOpenApiTag(tag, keyCountMap.get(tag._id) ?? 0));
  }

  /** 创建当前成员的自定义 API Key 标签。 */
  async createTag({
    teamId,
    tmbId,
    name,
    tx
  }: {
    teamId: string;
    tmbId: string;
    name: string;
    tx?: DbSession;
  }): Promise<OpenApiTagType> {
    const normalizedName = normalizeOpenApiTagName(name);
    const exists = await this.openApiTagRepo.existsByNormalizedName({
      teamId,
      tmbId,
      normalizedName,
      tx
    });
    if (exists) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }

    const firstTag = await this.openApiTagRepo.findFirstOrderByMember({
      teamId,
      tmbId,
      tx
    });
    const currentNow = this.now();

    try {
      const created = await this.openApiTagRepo.create({
        data: {
          teamId,
          tmbId,
          name,
          normalizedName,
          type: 'custom',
          // 新建标签默认放到最前面，避免用户创建后还要滚到底部查找。
          order: (firstTag?.order ?? 10) - 10,
          createTime: currentNow,
          updateTime: currentNow
        },
        tx
      });

      return serializeOpenApiTag(created);
    } catch (error) {
      // 并发创建同名标签命中唯一索引时，映射为与串行判重一致的业务参数错误。
      if (isDbUniqueConflictError(error)) {
        return Promise.reject(CommonErrEnum.invalidParams);
      }
      throw error;
    }
  }

  /**
   * 更新当前成员的 API Key 标签。
   *
   * 历史数据里可能存在 `type=system` 的标签，当前按普通标签处理，允许重命名和排序。
   */
  async updateTag({
    teamId,
    tmbId,
    tagId,
    name,
    order,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tagId: string;
    name?: string;
    order?: number;
    tx?: DbSession;
  }): Promise<void> {
    const tag = await this.openApiTagRepo.findByIdForMember({
      id: tagId,
      teamId,
      tmbId,
      tx
    });
    if (!tag) {
      return Promise.reject(CommonErrEnum.invalidResource);
    }

    const normalizedName = name === undefined ? undefined : normalizeOpenApiTagName(name);
    if (normalizedName !== undefined && normalizedName.length > 0) {
      const exists = await this.openApiTagRepo.existsByNormalizedName({
        teamId,
        tmbId,
        normalizedName,
        excludeId: tagId,
        tx
      });
      if (exists) {
        return Promise.reject(CommonErrEnum.invalidParams);
      }
    }

    try {
      const { matchedCount } = await this.openApiTagRepo.updateByIdForMember({
        id: tagId,
        teamId,
        tmbId,
        data: {
          ...(name !== undefined && {
            name,
            normalizedName
          }),
          ...(order !== undefined && { order }),
          updateTime: this.now()
        },
        tx
      });
      if (matchedCount === 0) {
        return Promise.reject(CommonErrEnum.invalidResource);
      }
    } catch (error) {
      // 并发重命名命中唯一索引时，映射为与串行判重一致的业务参数错误。
      if (isDbUniqueConflictError(error)) {
        return Promise.reject(CommonErrEnum.invalidParams);
      }
      throw error;
    }
  }

  /** 删除当前成员的标签，并在传入解绑回调时同步从成员的 API Key 绑定中解绑。 */
  async deleteTag({
    teamId,
    tmbId,
    tagId,
    unbindFromOpenApis,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tagId: string;
    unbindFromOpenApis?: UnbindTagFromOpenApisFn;
    tx?: DbSession;
  }): Promise<void> {
    const deletedCount = await this.openApiTagRepo.deleteByIdForMember({
      id: tagId,
      teamId,
      tmbId,
      tx
    });
    if (deletedCount === 0) {
      return Promise.reject(CommonErrEnum.invalidResource);
    }

    await unbindFromOpenApis?.({
      teamId,
      tmbId,
      tagId: normalizeEntityId(tagId),
      tx
    });
  }

  /**
   * 校验标签归属并返回去重后的标签 ID。
   *
   * API Key 当前按 tmbId 隔离管理，因此标签也必须属于同一个 teamId + tmbId。
   */
  async validateTags({
    teamId,
    tmbId,
    tags,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tags: string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const uniqueTagIds = Array.from(
      new Set(tags.map((id) => normalizeEntityId(toStringId(id))).filter(Boolean))
    );

    if (uniqueTagIds.length === 0) {
      return [];
    }

    const existingIds = await this.openApiTagRepo.findExistingIdsForMember({
      teamId,
      tmbId,
      tagIds: uniqueTagIds,
      tx,
      useReadReplica
    });

    if (existingIds.length !== uniqueTagIds.length) {
      return Promise.reject(CommonErrEnum.invalidResource);
    }

    return uniqueTagIds;
  }

  /** 根据标签 ID 批量读取标签，并按 tagId 组织成 Map，供 API Key list 组装返回。 */
  async getTagMap({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<Map<string, OpenApiTagType>> {
    const uniqueTagIds = Array.from(
      new Set(tagIds.map((id) => normalizeEntityId(toStringId(id))).filter(Boolean))
    );
    if (uniqueTagIds.length === 0) {
      return new Map<string, OpenApiTagType>();
    }

    const tags = await this.openApiTagRepo.findByIdsForMember({
      teamId,
      tmbId,
      tagIds: uniqueTagIds,
      tx,
      useReadReplica
    });

    return new Map(tags.map((tag) => [tag._id, serializeOpenApiTag(tag)]));
  }
}

export const openApiTagService = new OpenApiTagService();
