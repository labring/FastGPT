package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.AppsResource;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Synchronous application resource service mounted at {@code client.apps()}. */
public final class AppsService extends AppsResource {
  private final AppsLogsService logs;

  public AppsService(FastGPTTransport transport) {
    super(transport);
    this.logs = new AppsLogsService(transport);
  }

  @Override
  public AppsLogsService logs() {
    return logs;
  }
}
