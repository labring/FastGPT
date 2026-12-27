export enum SseResponseEventEnum {
  error = 'error',
  workflowDuration = 'workflowDuration', // workflow duration
  chatTitle = 'chatTitle', // generated chat title
  answer = 'answer', // animation stream
  fastAnswer = 'fastAnswer', // direct answer text, not animation
  flowNodeStatus = 'flowNodeStatus', // update node status
  flowNodeResponse = 'flowNodeResponse', // node response

  toolCall = 'toolCall', // tool start
  toolParams = 'toolParams', // tool params return
  toolResponse = 'toolResponse', // tool response return

  flowResponses = 'flowResponses', // sse response request
  updateVariables = 'updateVariables',

  interactive = 'interactive',

  // Agent
  plan = 'plan', // plan response
  /** @deprecated 旧版流式计划状态事件，当前不再发送；请直接监听 plan 事件。 */
  planStatus = 'planStatus', // legacy plan lifecycle status
  subAgentEvent = 'subAgentEvent', // nested sub-agent streaming envelope

  // Sandbox lifecycle
  sandboxStatus = 'sandboxStatus', // sandbox lifecycle phase notification
  skillCall = 'skillCall', // skill invocation announce (when SKILL.md is loaded)

  // Workflow Builder
  workflowBuilderVersion = 'workflowBuilderVersion',

  // Epoch recovery stream reset control event (internal SSE protocol for ChatBox clients)
  streamReset = 'streamReset'
}
export const StreamResumePhaseEvent = 'resumePhase';
export const StreamResumeCompletedEvent = 'resumeCompleted';
export const StreamResumeUnavailableEvent = 'resumeUnavailable';

export enum StreamResumePhaseEnum {
  catchup = 'catchup',
  live = 'live'
}

export enum StreamResumeUnavailableReasonEnum {
  memoryPressure = 'memoryPressure',
  mirrorUnavailable = 'mirrorUnavailable'
}

export enum DispatchNodeResponseKeyEnum {
  answerText = 'answerText', // answer text
  reasoningText = 'reasoningText', // reasoning text

  skipHandleId = 'skipHandleId', // skip handle id
  nodeResponse = 'responseData', // run node response
  toolResponse = 'toolResponse', // The result is passed back to the tool node for use
  assistantResponses = 'assistantResponses', // assistant response
  rewriteHistories = 'rewriteHistories', // If have the response, workflow histories will be rewrite
  interactive = 'INTERACTIVE', // is interactive
  runTimes = 'runTimes', // run times
  newVariables = 'newVariables', // new variables
  memories = 'system_memories', // memories
  customFeedbacks = 'customFeedbacks', // custom feedbacks

  /** @deprecated */
  nodeDispatchUsages = 'nodeDispatchUsages' // the node bill.
}
