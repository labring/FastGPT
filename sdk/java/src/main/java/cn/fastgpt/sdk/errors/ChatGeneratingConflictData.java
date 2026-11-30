package cn.fastgpt.sdk.errors;

/**
 * Structured recovery metadata extracted from {@code chatIsGenerating} (HTTP 409) errors.
 *
 * @param responseChatItemId active assistant turn ID to resume when non-empty
 * @param reusePreviousAi whether the server indicated the previous AI message should be reused
 */
public record ChatGeneratingConflictData(String responseChatItemId, boolean reusePreviousAi) {}
