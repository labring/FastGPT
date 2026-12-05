import type { BlockedPrivateDalImportLocation } from './privateBoundary.mjs';

export type DalContractPurityViolation = {
  message: string;
  loc: BlockedPrivateDalImportLocation;
};

export declare const findDalContractPurityViolationsInSource: (params: {
  filePath: string;
  content: string;
  ts: typeof import('typescript');
}) => DalContractPurityViolation[];
