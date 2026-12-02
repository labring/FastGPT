import { formatFileSize } from '@fastgpt/global/common/file/tools';
import { getSystemResourceInfo } from './resource';

export type ReadableSystemResourceInfo = {
  cpu: {
    available: number;
  };
  memory: {
    limit: string;
    available: string;
  };
};

/** 获取适合启动日志展示的系统资源快照，不改变调度使用的原始字节值。 */
export const getReadableSystemResourceInfo = (): ReadableSystemResourceInfo => {
  const { cpu, memory } = getSystemResourceInfo();

  return {
    cpu: {
      available: cpu.availableCpuCount
    },
    memory: {
      limit: formatFileSize(memory.constrainedMemoryBytes),
      available: formatFileSize(memory.availableMemoryBytes)
    }
  };
};
