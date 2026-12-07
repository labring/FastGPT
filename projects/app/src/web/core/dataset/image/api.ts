import { POST } from '@/web/common/api/request';
import type { ImageCreateDatasetCollectionParams } from '@fastgpt/global/openapi/core/dataset/collection/createApi';

export const createImageDatasetCollection = async ({
  files,
  onUploadProgress,
  ...data
}: ImageCreateDatasetCollectionParams & {
  onUploadProgress?: (e: number) => void;
  files: File[];
}) => {
  const formData = new FormData();
  files.forEach((file) => {
    formData.append('file', file, file.name);
  });
  formData.append('data', JSON.stringify(data));

  return await POST<{ collectionId: string }>({
    url: '/core/dataset/collection/create/images',
    data: formData,
    config: {
      timeout: 600000,
      onUploadProgress: (e) => {
        if (!onUploadProgress) return;
        if (!e.progress) {
          return onUploadProgress(0);
        }
        const percent = +Math.round(e.progress * 100).toFixed(2);
        onUploadProgress(percent);
      }
    }
  });
};

export const insertImagesToCollection = async ({
  files,
  collectionId,
  onUploadProgress
}: {
  onUploadProgress?: (e: number) => void;
  files: File[];
  collectionId: string;
}) => {
  const formData = new FormData();
  files.forEach((file) => {
    formData.append('file', file, file.name);
  });
  formData.append('data', JSON.stringify({ collectionId }));

  return await POST<{ collectionId: string }>({
    url: '/core/dataset/data/insertImages',
    data: formData,
    config: {
      timeout: 600000,
      onUploadProgress: (e) => {
        if (!onUploadProgress) return;
        if (!e.progress) {
          return onUploadProgress(0);
        }
        const percent = +Math.round(e.progress * 100).toFixed(2);
        onUploadProgress(percent);
      }
    }
  });
};
