package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.ChatHistoriesListParams;
import cn.fastgpt.sdk.generated.models.ChatHistoriesListRes;
import cn.fastgpt.sdk.generated.resources.AsyncChatHistoriesResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous chat history service adding offset auto-pagination. */
public final class AsyncChatHistoriesService extends AsyncChatHistoriesResource {
  public AsyncChatHistoriesService(FastGPTTransport transport) {
    super(transport);
  }

  public AutoPager<ChatHistoriesListRes.ChatHistoriesListResListItem> listAutoPaging(
      ChatHistoriesListParams params) {
    return listAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<ChatHistoriesListRes.ChatHistoriesListResListItem> listAutoPaging(
      ChatHistoriesListParams params, PagerOptions options) {
    PagerOptions cfg = PaginationSupport.safeOptions(options);
    RequestOptions reqOpts = PaginationSupport.requestOptionsOrNone(cfg);
    int startOffset =
        PaginationSupport.initialOffset(params.offset(), params.pageNum(), params.pageSize(), cfg);
    int defaultSize = PaginationSupport.defaultSize(params.pageSize());

    return AutoPager.offset(
        startOffset,
        defaultSize,
        cfg,
        (offset, pageSize) -> {
          ChatHistoriesListParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          ChatHistoriesListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
