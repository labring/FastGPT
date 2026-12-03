import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import path from 'path';
import { type ClientSession } from '../../../common/mongo';
import { serviceEnv } from '../../../env';
import { bridgeClientSessionToDbSession } from '../../mongo/sessionRun';
import { getS3AvatarSource } from '../../s3/sources/avatar';
import { imageService } from './service';

const imageRouteBase = serviceEnv.NEXT_PUBLIC_BASE_URL;

/**
 * 事务外准备 S3 托管头像副本（默认写入 24h 临时 TTL）。
 * 对历史 Mongo 图片、静态图标或外部 URL 原样返回，不触发数据库写入，
 * 以便历史 Mongo 头像继续在业务事务内通过 `copyLegacyMongoAvatar` 随事务提交/回滚。
 */
export const prepareS3AvatarCopy = async ({
  teamId,
  imageUrl,
  temporary = true
}: {
  teamId: string;
  imageUrl?: string;
  temporary?: boolean;
}): Promise<string | undefined> => {
  if (!imageUrl) return;

  const avatarSource = getS3AvatarSource();
  if (!avatarSource.extractManagedKey(imageUrl)) {
    return imageUrl;
  }

  const filename = (() => {
    const extname = path.extname(imageUrl);
    if (!extname) return getNanoid(6);
    return path.basename(imageUrl);
  })();
  return avatarSource.copyAvatar({
    key: imageUrl,
    teamId,
    filename,
    temporary
  });
};

/**
 * 事务内复制历史 Mongo 二进制头像，使其随业务事务原子提交或回滚。
 * S3 托管头像（应已在事务外由 `prepareS3AvatarCopy` 复制）与其他非 Mongo 路径原样返回。
 */
export const copyLegacyMongoAvatar = async ({
  teamId,
  imageUrl,
  session
}: {
  teamId: string;
  imageUrl?: string;
  session?: ClientSession;
}): Promise<string | undefined> => {
  if (!imageUrl) return;
  if (getS3AvatarSource().extractManagedKey(imageUrl)) {
    return imageUrl;
  }

  const paths = imageUrl.split('/');
  const name = paths[paths.length - 1];
  const id = name.split('.')[0];

  if (id && isValidEntityId(id)) {
    const copied = await imageService.copyImage({
      id,
      teamId,
      tx: bridgeClientSessionToDbSession(session, 'main')
    });
    if (!copied) return imageUrl;
    return `${imageRouteBase}${imageBaseUrl}${copied.id}.${copied.mime?.split('/')[1]}`;
  }

  return imageUrl;
};

export const copyAvatarImage = async ({
  teamId,
  imageUrl,
  temporary,
  session
}: {
  teamId: string;
  imageUrl: string;
  temporary: boolean;
  session?: ClientSession;
}) => {
  if (!imageUrl) return;

  if (getS3AvatarSource().extractManagedKey(imageUrl)) {
    return prepareS3AvatarCopy({ teamId, imageUrl, temporary });
  }

  return copyLegacyMongoAvatar({ teamId, imageUrl, session });
};

export const removeImageByPath = (imagePath?: string, session?: ClientSession) => {
  if (!imagePath) return;

  const paths = imagePath.split('/');
  const name = paths[paths.length - 1];

  if (!name) return;

  const id = name.split('.')[0];
  if (!id) return;

  if (isValidEntityId(id)) {
    return imageService.deleteImageById({
      id,
      tx: bridgeClientSessionToDbSession(session, 'main')
    });
  } else if (getS3AvatarSource().extractManagedKey(imagePath)) {
    return getS3AvatarSource().deleteAvatar(imagePath, session);
  }
};

export async function readMongoImg({ id }: { id: string }) {
  return imageService.readImage({ id });
}

export async function delImgByRelatedId({
  teamId,
  relateIds,
  session
}: {
  teamId: string;
  relateIds: string[];
  session?: ClientSession;
}): Promise<number | undefined> {
  const tx = bridgeClientSessionToDbSession(session, 'main');
  if (relateIds.length === 0) return;

  return imageService.deleteImagesByRelatedIds({
    teamId,
    relatedIds: relateIds,
    tx
  });
}
