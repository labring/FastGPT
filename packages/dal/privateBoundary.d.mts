export declare const PRIVATE_DAL_REPO_ALIAS_RE: RegExp;

export declare const DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES: readonly string[];

export declare const DAL_REPO_TYPE_FORBIDDEN_DRIVER_IMPORT_GROUPS: readonly string[];

export declare const isBlockedPrivateDalRepoImport: (params: {
  source: string;
  importer?: string;
  repoRoot?: string;
}) => boolean;

export declare const isBlockedLegacyCommonMongoImport: (params: {
  source: string;
  importer?: string;
  repoRoot?: string;
}) => boolean;

export type BlockedPrivateDalImportLocation = {
  start: { line: number; column: number };
  end: { line: number; column: number };
};

export type BlockedPrivateDalImportViolation = {
  specifier: string;
  loc: BlockedPrivateDalImportLocation;
};

export declare const extractStaticModuleSpecifierNodes: (params: {
  sourceFile: import('typescript').SourceFile;
  ts: typeof import('typescript');
}) => Array<import('typescript').StringLiteral | import('typescript').NoSubstitutionTemplateLiteral>;

export declare const findBlockedPrivateDalImportsInSource: (params: {
  filePath: string;
  content: string;
  ts: typeof import('typescript');
  repoRoot?: string;
}) => BlockedPrivateDalImportViolation[];

export declare const findBlockedLegacyCommonMongoImportsInSource: (params: {
  filePath: string;
  content: string;
  ts: typeof import('typescript');
  repoRoot?: string;
}) => BlockedPrivateDalImportViolation[];
