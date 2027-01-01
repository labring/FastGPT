import { UserError } from '@fastgpt/global/common/error/utils';

const readFileFormatErrorBrand = Symbol.for('fastgpt.ReadFileFormatError');
const readFileLimitErrorBrand = Symbol.for('fastgpt.ReadFileLimitError');

/**
 * 已确认的文件格式或结构校验失败（损坏归档、非法 XML/坐标、多工作表或合并单元格等）。
 * 继承 UserError 以与解析器内部意外异常和基础设施故障隔离，并降级 Worker 运维告警。
 */
export class ReadFileFormatError extends UserError {
  readonly [readFileFormatErrorBrand] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, undefined, options);
    this.name = 'ReadFileFormatError';
  }
}

export const isReadFileFormatError = (error: unknown): error is ReadFileFormatError =>
  error instanceof ReadFileFormatError ||
  (typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, readFileFormatErrorBrand) === true);

/**
 * 输入超出解析安全预算（行数、列数、单元格数、合并填充数、解压字节数、归档条目数或单标签长度）的主动拒绝。
 * 继承 RangeError 以兼容既有回导上限契约，同时通过品牌与意外 RangeError 和格式错误隔离。
 */
export class ReadFileLimitError extends RangeError {
  readonly [readFileLimitErrorBrand] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReadFileLimitError';
  }
}

export const isReadFileLimitError = (error: unknown): error is ReadFileLimitError =>
  error instanceof ReadFileLimitError ||
  (typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, readFileLimitErrorBrand) === true);
