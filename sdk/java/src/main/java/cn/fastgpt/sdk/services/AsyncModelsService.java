package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.AsyncModelsResource;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous model catalog and summary service mounted at {@code asyncClient.models()}. */
public final class AsyncModelsService extends AsyncModelsResource {
  public AsyncModelsService(FastGPTTransport transport) {
    super(transport);
  }
}
