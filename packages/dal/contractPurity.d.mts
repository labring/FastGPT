import type { BlockedPrivateDalImportLocation } from './privateBoundary.mjs';

export type DalContractPurityViolation = {
  kind: 'import' | 'identifier' | 'mongo-operator' | 'coerce-date';
  detail: string;
  message: string;
  loc: BlockedPrivateDalImportLocation;
};

export declare const findDalContractPurityViolationsInSource: (params: {
  filePath: string;
  content: string;
  ts: typeof import('typescript');
}) => DalContractPurityViolation[];
