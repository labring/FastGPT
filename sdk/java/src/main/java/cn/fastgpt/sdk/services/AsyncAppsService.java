package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.generated.resources.AsyncAppsResource;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous application resource service mounted at {@code asyncClient.apps()}. */
public final class AsyncAppsService extends AsyncAppsResource {
  private final AsyncAppsLogsService logs;

  public AsyncAppsService(FastGPTTransport transport) {
    super(transport);
    this.logs = new AsyncAppsLogsService(transport);
  }

  @Override
  public AsyncAppsLogsService logs() {
    return logs;
  }
}
