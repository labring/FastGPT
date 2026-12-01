package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.ModelsResource;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Synchronous model catalog and summary service mounted at {@code client.models()}. */
public final class ModelsService extends ModelsResource {
  public ModelsService(FastGPTTransport transport) {
    super(transport);
  }
}
