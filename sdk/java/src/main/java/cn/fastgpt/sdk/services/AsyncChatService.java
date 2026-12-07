package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.AsyncChatResource;
import cn.fastgpt.sdk.interactive.AsyncChatInteractiveHelper;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous chat service mounted at {@code asyncClient.chat()}. */
public final class AsyncChatService extends AsyncChatResource {
  private final AsyncChatHistoriesService histories;
  private final AsyncChatRecordsService records;
  private final AsyncChatInteractiveHelper interactive;

  public AsyncChatService(FastGPTTransport transport) {
    super(transport);
    this.histories = new AsyncChatHistoriesService(transport);
    this.records = new AsyncChatRecordsService(transport);
    this.interactive = new AsyncChatInteractiveHelper(this);
  }

  @Override
  public AsyncChatHistoriesService histories() {
    return histories;
  }

  @Override
  public AsyncChatRecordsService records() {
    return records;
  }

  public AsyncChatInteractiveHelper interactive() {
    return interactive;
  }
}
