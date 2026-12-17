import { getMeter } from '@fastgpt-sdk/otel/metrics';
import { documentFileExtensions } from '@fastgpt/global/common/file/constants';
import type { FileSource } from '../file/read/source';
import type {
  WorkerLoadFileResult,
  WorkerRunHandlers,
  WorkerTaskResourceController
} from '../../worker/utils';

const callers = ['chat', 'dataset', 'dataset_import', 'dataset_export'] as const;
export type ReadFileCaller = (typeof callers)[number];
const fileSources: ReadonlySet<string> = new Set(['s3', 'externalHttp', 'localFile', 'buffer']);
const formats: ReadonlySet<string> = new Set(documentFileExtensions.map((ext) => ext.slice(1)));

/** 未知扩展名可能来自外部 URL，只保留支持的固定格式。 */
export const getReadFileFormat = (extension: string) => {
  const format = extension.replace(/^\./, '').toLowerCase();
  if (!format) return 'unknown';
  return formats.has(format) ? format : 'other';
};

const getSizeBucket = (bytes?: number) => {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes < 64 * 1024) return 'lt_64kib';
  if (bytes < 1024 * 1024) return '64kib_1mib';
  if (bytes < 10 * 1024 * 1024) return '1mib_10mib';
  if (bytes < 50 * 1024 * 1024) return '10mib_50mib';
  return 'ge_50mib';
};

const meterName = 'fastgpt.file.worker';
const durationOptions = {
  unit: 'ms',
  advice: {
    explicitBucketBoundaries: [
      0.1, 0.5, 1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000,
      300000, 600000
    ]
  }
};

const createInstruments = (meter: ReturnType<typeof getMeter>) => ({
  meter,
  tasks: meter.createCounter('fastgpt.file.worker.tasks'),
  uploads: meter.createCounter('fastgpt.file.worker.uploads'),
  queue: meter.createHistogram('fastgpt.file.worker.queue.duration', durationOptions),
  execution: meter.createHistogram('fastgpt.file.worker.execution.duration', durationOptions),
  total: meter.createHistogram('fastgpt.file.worker.total.duration', durationOptions),
  load: meter.createHistogram('fastgpt.file.worker.load.duration', durationOptions),
  parse: meter.createHistogram('fastgpt.file.worker.parse.duration', durationOptions),
  upload: meter.createHistogram('fastgpt.file.worker.upload.duration', durationOptions)
});

let instruments: ReturnType<typeof createInstruments> | undefined;

/**
 * 每次提交独立计时，仅由池的终态回调上报。提前终止时在终态截断进行中的 I/O，
 * 迟到回调不会二次上报。解析时间包含等待图片上传的时间，二者不能相加。
 */
export const withReadFileMetrics = ({
  source,
  caller,
  extension,
  sizeBytes,
  loadFile,
  uploadFile,
  signal
}: {
  source: FileSource['kind'] | 'buffer';
  caller?: ReadFileCaller;
  extension: string;
  sizeBytes?: number;
  loadFile?: (params: {
    controller: WorkerTaskResourceController;
    signal: AbortSignal;
    onMaterialized: (file: { extension: string; sizeBytes: number }) => void;
  }) => Promise<WorkerLoadFileResult>;
} & Pick<WorkerRunHandlers, 'signal' | 'uploadFile'>): WorkerRunHandlers => {
  let loadStartedAt: number | undefined;
  let loadEndedAt: number | undefined;
  let uploads = 0;
  let activeUploads = 0;
  let uploadStartedAt = 0;
  let uploadDurationMs = 0;

  return {
    signal,
    loadFile: loadFile
      ? async (controller, signal) => {
          loadStartedAt = performance.now();
          try {
            return await loadFile({
              controller,
              signal,
              onMaterialized: (file) => {
                extension = file.extension;
                sizeBytes = file.sizeBytes;
              }
            });
          } finally {
            loadEndedAt = performance.now();
          }
        }
      : undefined,
    uploadFile: uploadFile
      ? async (request) => {
          // 多张图片并行上传时只计区间并集，避免重复累计重叠耗时。
          uploads++;
          if (activeUploads++ === 0) uploadStartedAt = performance.now();
          try {
            return await uploadFile(request);
          } finally {
            if (--activeUploads === 0) uploadDurationMs += performance.now() - uploadStartedAt;
          }
        }
      : undefined,
    onFinished: ({
      firstTask,
      outcome,
      queueDurationMs,
      executionDurationMs,
      processingDurationMs
    }) => {
      const end = performance.now();
      const meter = getMeter(meterName);
      if (instruments?.meter !== meter) instruments = createInstruments(meter);
      const attributes = {
        caller: caller && callers.includes(caller) ? caller : 'other',
        source: fileSources.has(source) ? source : 'other',
        format: getReadFileFormat(extension),
        size_bucket: getSizeBucket(sizeBytes),
        outcome
      };
      instruments.tasks.add(1, attributes);
      instruments.queue.record(queueDurationMs, attributes);
      instruments.total.record(queueDurationMs + executionDurationMs, attributes);
      if (executionDurationMs > 0) {
        instruments.execution.record(executionDurationMs, { ...attributes, first_task: firstTask });
      }
      if (loadStartedAt !== undefined) {
        instruments.load.record((loadEndedAt ?? end) - loadStartedAt, attributes);
      }
      if (processingDurationMs !== undefined) {
        instruments.parse.record(processingDurationMs, attributes);
      }
      if (uploads) {
        instruments.uploads.add(uploads, attributes);
        instruments.upload.record(
          uploadDurationMs + (activeUploads ? end - uploadStartedAt : 0),
          attributes
        );
      }
    }
  };
};
