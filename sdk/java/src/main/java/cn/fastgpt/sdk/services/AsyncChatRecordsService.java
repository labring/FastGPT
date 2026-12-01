package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.ChatRecordsListParams;
import cn.fastgpt.sdk.generated.models.ChatRecordsListRes;
import cn.fastgpt.sdk.generated.resources.AsyncChatRecordsResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;
import java.util.Map;

/** Asynchronous chat record service adding offset auto-pagination. */
public final class AsyncChatRecordsService extends AsyncChatRecordsResource {
  public AsyncChatRecordsService(FastGPTTransport transport) {
    super(transport);
  }

  public AutoPager<Map<String, Object>> listAutoPaging(ChatRecordsListParams params) {
    return listAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<Map<String, Object>> listAutoPaging(
      ChatRecordsListParams params, PagerOptions options) {
    PagerOptions cfg = PaginationSupport.safeOptions(options);
    RequestOptions reqOpts = PaginationSupport.requestOptionsOrNone(cfg);

    return PaginationSupport.offsetOrPageNum(
        params.offset(),
        params.pageNum(),
        params.pageSize(),
        cfg,
        (offset, pageSize) -> {
          ChatRecordsListParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          ChatRecordsListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        },
        (pageNum, pageSize) -> {
          ChatRecordsListParams pageParams =
              params.toBuilder().omitOffset().pageNum(pageNum).pageSize(pageSize).build();
          ChatRecordsListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
