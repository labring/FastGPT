package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.ChatResource;
import cn.fastgpt.sdk.interactive.ChatInteractiveHelper;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/**
 * Synchronous chat service mounted at {@code client.chat()}, exposing completions, histories,
 * records, feedbacks, and interactive helpers.
 */
public final class ChatService extends ChatResource {
  private final ChatHistoriesService histories;
  private final ChatRecordsService records;
  private final ChatInteractiveHelper interactive;

  public ChatService(FastGPTTransport transport) {
    super(transport);
    this.histories = new ChatHistoriesService(transport);
    this.records = new ChatRecordsService(transport);
    this.interactive = new ChatInteractiveHelper(this);
  }

  @Override
  public ChatHistoriesService histories() {
    return histories;
  }

  @Override
  public ChatRecordsService records() {
    return records;
  }

  public ChatInteractiveHelper interactive() {
    return interactive;
  }
}
