import { injectRepo } from '@fastgpt/dal/db/container';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import type { ImageRepository } from '@fastgpt/dal/db/repos/image/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';

export type ImageServiceDeps = {
  imageRepo?: ImageRepository;
  /** 可选 Base64 图片 MIME 推导函数（默认按需加载 `./utils`，使 L0 单测免于引入 `env.ts`）。 */
  guessBase64ImageType?: (base64: string) => string;
};

/**
 * Mongo 图片存储领域服务（历史头像与旧版解析图片兼容层）。
 * 通过构造函数注入 `ImageRepository`，封装只读副本读取、租户隔离拷贝及单条/关联/按团队清理逻辑。
 */
export class ImageService {
  private readonly imageRepo: ImageRepository;
  private readonly guessBase64ImageType?: (base64: string) => string;

  constructor(deps: ImageServiceDeps = {}) {
    this.imageRepo = deps.imageRepo ?? injectRepo(ImageRepoToken);
    this.guessBase64ImageType = deps.guessBase64ImageType;
  }

  /** 按图片 ID（自动剥离 URL 后缀扩展名）从只读优先副本读取二进制载荷与 MIME 类型。 */
  async readImage({
    id,
    tx
  }: {
    id: string;
    tx?: DbSession;
  }): Promise<{ binary: Buffer; mime: string }> {
    const formatId = id.replace(/\.[^/.]+$/, '');
    const data = await this.imageRepo.findById({
      id: formatId,
      tx,
      useReadReplica: true
    });
    if (!data) {
      throw new UserError('Image not found');
    }

    const mime = await (async () => {
      if (data.metadata?.mime !== undefined) {
        return data.metadata.mime;
      }
      const base64 = data.binary.toString('base64');
      if (this.guessBase64ImageType !== undefined) {
        return this.guessBase64ImageType(base64);
      }
      // 延迟加载避免模块导入期触发 `./utils` -> `env.ts` 校验，保持 L0 纯单测隔离性。
      const { guessBase64ImageType } = await import('./utils');
      return guessBase64ImageType(base64);
    })();

    return {
      binary: data.binary,
      mime
    };
  }

  /** 按 `teamId` 校验归属后复制指定图片记录；图片不存在或 ID 非法时返回 `null`。 */
  async copyImage({
    id,
    teamId,
    tx
  }: {
    id: string;
    teamId: string;
    tx?: DbSession;
  }): Promise<{ id: string; mime?: string } | null> {
    if (!isValidEntityId(id) && tx === undefined) {
      return null;
    }

    const image = await this.imageRepo.findById({
      id,
      teamId,
      tx
    });
    if (!image) {
      return null;
    }

    const created = await this.imageRepo.create({
      data: {
        teamId,
        binary: image.binary,
        ...(image.metadata !== undefined ? { metadata: image.metadata } : {})
      },
      tx
    });

    return {
      id: created._id,
      mime: image.metadata?.mime
    };
  }

  /** 按 `_id` 删除单条图片记录。 */
  async deleteImageById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    return this.imageRepo.deleteById({ id, tx });
  }

  /** 按 `teamId` 与关联业务 ID 批量删除旧版解析图片。 */
  async deleteImagesByRelatedIds({
    teamId,
    relatedIds,
    tx
  }: {
    teamId: string;
    relatedIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    if (relatedIds.length === 0 && tx === undefined) {
      return 0;
    }

    return this.imageRepo.deleteByRelatedIds({
      teamId,
      relatedIds,
      tx
    });
  }

  /** 删除指定团队下的全部历史图片记录。 */
  async deleteImagesByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    return this.imageRepo.deleteByTeam({ teamId, tx });
  }
}

export const imageService = new ImageService();
