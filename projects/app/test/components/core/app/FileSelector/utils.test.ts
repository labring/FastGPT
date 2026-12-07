import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSelectorRenderItemType } from '@/components/core/app/FileSelector/type';
import {
  appendFileSelectorSelectedFiles,
  applyFileSelectorLinkInference,
  getFileSelectorDisplayIcon,
  hasFileSelectorError,
  inferFileSelectorLinkFilename,
  inferFileSelectorType,
  isFileSelectorCleanValueEcho,
  isFileSelectorPreviewUrlMissing,
  isFileSelectorUploading,
  markFileSelectorUploadError,
  markFileSelectorUploading,
  markFileSelectorUploadProgress,
  markFileSelectorUploadSuccess,
  mergeFileSelectorExternalValue,
  sanitizeFileSelectValue
} from '@/components/core/app/FileSelector/utils';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';

describe('sanitizeFileSelectValue', () => {
  it('retains uploaded preview URLs only for temporary debug values', () => {
    const files = [
      {
        key: 'file-key',
        url: 'https://example.com/preview.pdf',
        name: 'file.pdf',
        type: ChatFileTypeEnum.file
      }
    ];
    expect(sanitizeFileSelectValue(files, true)).toEqual([
      { ...files[0], type: ChatFileTypeEnum.document }
    ]);
    expect(sanitizeFileSelectValue(files)[0]).not.toHaveProperty('url');
    expect(
      sanitizeFileSelectValue([{ ...files[0], url: 'data:application/pdf;base64,abc' }], true)[0]
    ).not.toHaveProperty('url');
  });
  it('清洗 S3 文件对象，移除 base64 预览和上传态字段', () => {
    expect(
      sanitizeFileSelectValue([
        {
          id: 'file-id',
          key: 'apps/app/chat/file.png',
          url: 'https://signed-url.example.com/file.png',
          name: 'file.png',
          type: ChatFileTypeEnum.image,
          icon: 'data:image/png;base64,abc',
          rawFile: new File(['file'], 'file.png'),
          process: 100,
          status: 1,
          error: 'ignored'
        }
      ])
    ).toEqual([
      {
        key: 'apps/app/chat/file.png',
        name: 'file.png',
        type: ChatFileTypeEnum.image
      }
    ]);
  });

  it('保留 URL 上传文件的 url，并兼容非 base64 字符串 URL', () => {
    expect(
      sanitizeFileSelectValue([
        {
          id: 'url-id',
          url: 'https://example.com/file.pdf',
          name: 'https://example.com/file.pdf',
          type: ChatFileTypeEnum.file,
          icon: 'common/link'
        },
        'https://example.com/legacy.pdf',
        'data:image/png;base64,abc'
      ])
    ).toEqual([
      {
        url: 'https://example.com/file.pdf',
        name: 'https://example.com/file.pdf',
        type: ChatFileTypeEnum.document
      },
      {
        url: 'https://example.com/legacy.pdf',
        name: 'https://example.com/legacy.pdf',
        type: ChatFileTypeEnum.document
      }
    ]);
  });

  it('兼容缺少 type 的历史文件对象，并按文件名推断图片类型', () => {
    expect(
      sanitizeFileSelectValue([
        {
          key: 'chat/files/image.png',
          name: 'image.png'
        },
        {
          url: 'https://example.com/report.pdf',
          name: 'report.pdf'
        },
        'https://example.com/legacy.jpg'
      ])
    ).toEqual([
      {
        key: 'chat/files/image.png',
        name: 'image.png',
        type: ChatFileTypeEnum.image
      },
      {
        url: 'https://example.com/report.pdf',
        name: 'report.pdf',
        type: ChatFileTypeEnum.document
      },
      {
        url: 'https://example.com/legacy.jpg',
        name: 'https://example.com/legacy.jpg',
        type: ChatFileTypeEnum.image
      }
    ]);
  });

  it('过滤仅存在于组件内部上传态的未完成文件', () => {
    expect(
      sanitizeFileSelectValue([
        {
          id: 'uploading',
          name: 'uploading.png',
          type: ChatFileTypeEnum.image,
          icon: 'data:image/png;base64,abc',
          rawFile: new File(['file'], 'uploading.png'),
          status: 0,
          process: 30
        }
      ])
    ).toEqual([]);
  });

  it('空数组返回空数组', () => {
    expect(sanitizeFileSelectValue([])).toEqual([]);
  });

  it('兼容历史脏数据中的 null 和 undefined 文件项', () => {
    expect(sanitizeFileSelectValue([null, undefined])).toEqual([]);
  });
});

describe('inferFileSelectorType', () => {
  it('按名称或 URL 归类，支持文件名参数和文档别名', () => {
    expect(inferFileSelectorType('https://example.com/download.php?filename=report.pdf')).toBe(
      ChatFileTypeEnum.document
    );
    expect(inferFileSelectorType('README.MARKDOWN')).toBe(ChatFileTypeEnum.document);
    expect(inferFileSelectorType('https://example.com/image.png?token=1')).toBe(
      ChatFileTypeEnum.image
    );
    expect(inferFileSelectorType('report.pdf')).toBe(ChatFileTypeEnum.document);
    expect(inferFileSelectorType('report.unknown')).toBe(ChatFileTypeEnum.unknown);
  });
});

describe('inferFileSelectorLinkFilename', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['https://example.com/audio.mp3?token=1', 'audio.mp3'],
    ['https://example.com/encoded%2Epdf', 'encoded.pdf'],
    ['https://example.com/download?filename=video.mp4', 'video.mp4'],
    ['https://example.com/report.unknown', 'report.unknown'],
    ['https://example.com/download?filename=opaque', 'opaque'],
    ['https://example.com/bad%.pdf', 'bad%.pdf']
  ])('仅从链接已有信息推导文件名：%s', (url, filename) => {
    expect(inferFileSelectorLinkFilename(url)).toBe(filename);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('未知文件名外链不发送网络请求，保留通用图标', () => {
    expect(inferFileSelectorLinkFilename('https://example.com/download?token=abc')).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['', '/relative', 'not a URL', 'data:audio/wav;base64,abc', 'ftp://example.com/audio'])(
    '非 HTTP(S) 链接不推导：%s',
    (url) => {
      expect(inferFileSelectorLinkFilename(url)).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});

describe('applyFileSelectorLinkInference', () => {
  const baseFile: FileSelectorRenderItemType = {
    id: 'link-1',
    status: 1,
    type: ChatFileTypeEnum.unknown,
    url: 'https://example.com/download?token=abc',
    name: 'https://example.com/download?token=abc',
    icon: 'file/fill/file'
  };

  it('回填服务端识别的文档文件名、类型与图标', () => {
    const next = applyFileSelectorLinkInference({
      files: [baseFile],
      id: 'link-1',
      url: baseFile.url!,
      inferred: { type: ChatFileTypeEnum.document, filename: 'report.pdf' }
    });

    expect(next).toEqual([
      {
        ...baseFile,
        name: 'report.pdf',
        type: ChatFileTypeEnum.document,
        icon: 'file/fill/pdf'
      }
    ]);
  });

  it('识别为图片时保留名称与类型，列表使用本地图片图标而非第三方 URL', () => {
    const next = applyFileSelectorLinkInference({
      files: [baseFile],
      id: 'link-1',
      url: baseFile.url!,
      inferred: { type: ChatFileTypeEnum.image, filename: 'photo.png' }
    });

    expect(next?.[0]).toMatchObject({
      name: 'photo.png',
      type: ChatFileTypeEnum.image,
      icon: 'image'
    });
  });

  it('条目已删除、URL 变更或未识别出有效信息时返回 undefined', () => {
    expect(
      applyFileSelectorLinkInference({
        files: [],
        id: 'link-1',
        url: baseFile.url!,
        inferred: { type: ChatFileTypeEnum.audio, filename: 'a.mp3' }
      })
    ).toBeUndefined();

    expect(
      applyFileSelectorLinkInference({
        files: [{ ...baseFile, url: 'https://example.com/other' }],
        id: 'link-1',
        url: baseFile.url!,
        inferred: { type: ChatFileTypeEnum.audio, filename: 'a.mp3' }
      })
    ).toBeUndefined();

    expect(
      applyFileSelectorLinkInference({
        files: [baseFile],
        id: 'link-1',
        url: baseFile.url!,
        inferred: { type: ChatFileTypeEnum.unknown }
      })
    ).toBeUndefined();
  });
});

describe('FileSelector upload state', () => {
  it('仅在存在上传错误时阻止表单提交', () => {
    expect(hasFileSelectorError([{ error: 'upload failed' }, {}])).toBe(true);
    expect(hasFileSelectorError([{}, { error: '' }])).toBe(false);
  });

  it('外部空值刷新时保留本地上传中和失败文件', () => {
    const uploadingFile: FileSelectorRenderItemType = {
      id: 'uploading',
      name: 'uploading.pdf',
      type: ChatFileTypeEnum.file,
      rawFile: new File(['file'], 'uploading.pdf'),
      status: 1,
      process: 30
    };
    const failedFile: FileSelectorRenderItemType = {
      id: 'failed',
      name: 'failed.pdf',
      type: ChatFileTypeEnum.file,
      rawFile: new File(['file'], 'failed.pdf'),
      status: 1,
      error: 'upload failed'
    };

    expect(
      mergeFileSelectorExternalValue({
        currentFiles: [uploadingFile, failedFile],
        externalFiles: []
      })
    ).toEqual([uploadingFile, failedFile]);
  });

  it('外部持久化值刷新时不会重复保留已完成文件', () => {
    const completedFile: FileSelectorRenderItemType = {
      id: 'completed',
      key: 'chat/files/completed.pdf',
      name: 'completed.pdf',
      type: ChatFileTypeEnum.file,
      status: 1
    };
    const externalFile: FileSelectorRenderItemType = {
      ...completedFile,
      id: 'external'
    };

    expect(
      mergeFileSelectorExternalValue({
        currentFiles: [completedFile],
        externalFiles: [externalFile]
      })
    ).toEqual([externalFile]);
  });

  it('仅将本次待上传文件置为上传态，不影响已完成文件', () => {
    const doneFile: FileSelectorRenderItemType = {
      id: 'done',
      key: 'apps/app/chat/done.png',
      name: 'done.png',
      type: ChatFileTypeEnum.image,
      status: 1,
      process: 100
    };
    const pendingFile: FileSelectorRenderItemType = {
      id: 'pending',
      name: 'pending.html',
      type: ChatFileTypeEnum.file,
      status: 0,
      process: 80,
      error: 'old error',
      rawFile: new File(['html'], 'pending.html')
    };
    const files = [doneFile, pendingFile];

    const uploadingFiles = markFileSelectorUploading(files);

    expect(uploadingFiles.map((file) => file.id)).toEqual(['pending']);
    expect(doneFile.process).toBe(100);
    expect(doneFile.status).toBe(1);
    expect(pendingFile.status).toBe(1);
    expect(pendingFile.process).toBe(0);
    expect(pendingFile.error).toBeUndefined();
  });

  it('有 key 或 url 的文件即使保留历史 process，也不应显示上传中', () => {
    expect(
      isFileSelectorUploading({
        status: 1,
        key: 'apps/app/chat/file.png',
        process: 100
      })
    ).toBe(false);
    expect(
      isFileSelectorUploading({
        status: 1,
        url: 'https://example.com/file.png',
        process: 100
      })
    ).toBe(false);
    expect(
      isFileSelectorUploading({
        status: 1,
        process: 30
      })
    ).toBe(true);
    expect(
      isFileSelectorUploading({
        status: 1,
        error: 'upload failed',
        process: 30
      })
    ).toBe(false);
  });

  it('上传成功或失败后按条目 ID 不可变更新并清理 process，避免完成文件继续显示 loading', () => {
    const files: FileSelectorRenderItemType[] = [
      {
        id: 'file-id',
        name: 'file.png',
        type: ChatFileTypeEnum.image,
        status: 1,
        process: 100
      }
    ];

    const uploaded = markFileSelectorUploadSuccess({
      files,
      id: 'file-id',
      key: 'apps/app/chat/file.png',
      url: 'https://signed-url.example.com/file.png'
    });

    expect(uploaded[0]).toMatchObject({
      key: 'apps/app/chat/file.png',
      url: 'https://signed-url.example.com/file.png'
    });
    expect(uploaded[0].process).toBeUndefined();
    expect(isFileSelectorUploading(uploaded[0])).toBe(false);

    const errored = markFileSelectorUploadError({
      files: markFileSelectorUploadProgress({ files: uploaded, id: 'file-id', process: 60 }),
      id: 'file-id',
      error: 'upload failed'
    });

    expect(errored[0].error).toBe('upload failed');
    expect(errored[0].process).toBeUndefined();
    expect(isFileSelectorUploading(errored[0])).toBe(false);
  });

  it('外链识别先返回、并发上传进度和完成后，不会覆盖已回填的外链名称和类型', () => {
    const initialFiles: FileSelectorRenderItemType[] = [
      {
        id: 'upload-1',
        name: 'local.txt',
        type: ChatFileTypeEnum.document,
        status: 1,
        process: 0
      },
      {
        id: 'link-1',
        name: 'https://example.com/download?token=abc',
        url: 'https://example.com/download?token=abc',
        type: ChatFileTypeEnum.unknown,
        status: 1,
        icon: 'file/fill/file'
      }
    ];

    // 1. 外链识别先返回，生成新列表
    const afterInfer = applyFileSelectorLinkInference({
      files: initialFiles,
      id: 'link-1',
      url: 'https://example.com/download?token=abc',
      inferred: { type: ChatFileTypeEnum.document, filename: 'report.pdf' }
    });
    expect(afterInfer).toBeDefined();

    // 2. 上传进度与成功基于最新列表按 ID 更新，不能退回旧数组中的裸外链
    const afterProgress = markFileSelectorUploadProgress({
      files: afterInfer!,
      id: 'upload-1',
      process: 50
    });
    const afterUpload = markFileSelectorUploadSuccess({
      files: afterProgress,
      id: 'upload-1',
      key: 'apps/app/chat/local.txt',
      url: 'https://signed-url.example.com/local.txt'
    });

    expect(sanitizeFileSelectValue(afterUpload)).toEqual([
      {
        key: 'apps/app/chat/local.txt',
        name: 'local.txt',
        type: ChatFileTypeEnum.document
      },
      {
        url: 'https://example.com/download?token=abc',
        name: 'report.pdf',
        type: ChatFileTypeEnum.document
      }
    ]);
  });

  it('刚选择的本地文件即使还没有 process，也应视为上传中', () => {
    expect(
      isFileSelectorUploading({
        status: 0,
        rawFile: new File(['file'], 'image.png')
      })
    ).toBe(true);
  });

  it('按当前最新列表剩余额度裁剪待上传文件，防止并发选图突破上限', () => {
    const existing: FileSelectorRenderItemType = {
      id: 'existing-1',
      name: 'first.png',
      type: ChatFileTypeEnum.image,
      status: 1,
      process: 0
    };
    const second: FileSelectorRenderItemType = {
      id: 'incoming-2',
      name: 'second.png',
      type: ChatFileTypeEnum.image,
      status: 0
    };

    expect(
      appendFileSelectorSelectedFiles({
        currentFiles: [existing],
        selectedFiles: [second],
        maxCount: 1
      })
    ).toEqual({
      acceptedFiles: [],
      nextFiles: [existing],
      exceeded: true
    });
  });
});

describe('FileSelector display icon', () => {
  it('图片历史值缺少预览 url 时，使用文件名图标兜底', () => {
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'image.png',
        key: 'chat/files/image.png'
      })
    ).toBe('image');
  });

  it('已保存的外部图片链接使用本地图标，避免渲染列表时向第三方发 GET 请求', () => {
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'photo.png',
        url: 'https://example.com/opaque?token=1'
      })
    ).toBe('image');

    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'https://example.com/opaque?token=1',
        url: 'https://example.com/opaque?token=1'
      })
    ).toBe('image');

    // 私有已上传图片（带 key）保留预览图
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'image.png',
        key: 'chat/files/image.png',
        url: 'https://signed-url.example.com/image.png'
      })
    ).toBe('https://signed-url.example.com/image.png');

    // 本地 data:image/ 缩略图保留，但协议相对或任意非内置 icon 必须被拒绝
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'local.png',
        icon: 'data:image/png;base64,abc'
      })
    ).toBe('data:image/png;base64,abc');
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.image,
        name: 'photo.png',
        icon: '//third-party.example.test/pixel.png',
        url: 'https://example.com/opaque?token=1'
      })
    ).toBe('image');
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.document,
        name: 'report.pdf',
        icon: '//third-party.example.test/pixel.png',
        url: 'https://example.com/report.pdf'
      })
    ).toBe('file/fill/pdf');
  });

  it('非图片 URL 文件缺少名称时，使用 URL 推断文件图标', () => {
    expect(
      getFileSelectorDisplayIcon({
        type: ChatFileTypeEnum.file,
        name: '',
        url: 'https://example.com/demo.pdf'
      })
    ).toBe('file/fill/pdf');
  });
});

describe('FileSelector preview url', () => {
  it('只有 key 但缺少 url 的有效文件需要补预览链接', () => {
    expect(
      isFileSelectorPreviewUrlMissing({
        key: 'apps/app/chat/image.png'
      })
    ).toBe(true);

    expect(
      isFileSelectorPreviewUrlMissing({
        key: 'apps/app/chat/image.png',
        url: 'https://signed-url.example.com/image.png'
      })
    ).toBe(false);

    expect(
      isFileSelectorPreviewUrlMissing({
        key: 'apps/app/chat/image.png',
        error: 'upload failed'
      })
    ).toBe(false);
  });
});

describe('FileSelector external sync', () => {
  it('后端补充同 key 的预览字段时，不应被当成清洗值回写跳过', () => {
    const cleanedValue = [
      {
        id: 'file-id',
        key: 'apps/app/chat/image.png',
        name: 'image.png',
        type: ChatFileTypeEnum.image
      }
    ];

    expect(
      isFileSelectorCleanValueEcho({
        value: cleanedValue,
        cleanedValue,
        lastEmittedValue: cleanedValue
      })
    ).toBe(true);

    expect(
      isFileSelectorCleanValueEcho({
        value: [
          {
            ...cleanedValue[0],
            url: 'https://signed-url.example.com/image.png'
          }
        ],
        cleanedValue,
        lastEmittedValue: cleanedValue
      })
    ).toBe(false);
  });
});
