export type ReadRawTextProps<T> = {
  extension: string;
  buffer: T;
  encoding: string;
};

export type ReadRawTextByBuffer = ReadRawTextProps<Buffer>;

export type UploadedFileResult = {
  key: string;
  previewUrl?: string;
};

export type UploadFileHandler = (data: {
  name: string;
  mime: string;
  buffer: ArrayBuffer;
}) => Promise<UploadedFileResult>;

export type TextItem = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontName?: string;
  fontSize?: number;
  confidence?: number;
};

export type ParsedPage = {
  pageNum: number;
  width: number;
  height: number;
  text: string;
  textItems: TextItem[];
};

export type ReadFileResponse = {
  rawText: string;
  /** 每页在 rawText 中的起始偏移：首元素 0 = 0-based 字符偏移，首元素 1 = 1-based 行号（内置解析恒为字符偏移；外部解析两种都可能，消费方按首元素判单位）；无页信息时不返回 */
  pageBoundaries?: number[];
  formatText?: string;
  /** 单工作表按行号排序的有值单元格，Map 的键为零基列坐标。 */
  xlsxRows?: Map<number, string>[];
  sourceMetadata?: {
    filename?: string;
    contentType?: string;
    extension?: string;
    encoding?: string;
  };
  tableInfo?: {
    sheetCount: number;
    mergedCellCount: number;
  };
};
