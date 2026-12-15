export type EvaluationRecoveryRepository = {
  /** 只读主库，返回仍需结项或有可重试评测项的有效评测 ID。 */
  iterateRunnableIds: () => AsyncGenerator<string>;
};
