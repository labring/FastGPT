package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.DatasetsDataListParams;
import cn.fastgpt.sdk.generated.models.DatasetsDataListRes;
import cn.fastgpt.sdk.generated.resources.AsyncDatasetsDataResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous dataset data chunks service adding offset auto-pagination. */
public final class AsyncDatasetsDataService extends AsyncDatasetsDataResource {
  public AsyncDatasetsDataService(FastGPTTransport transport) {
    super(transport);
  }

  public AutoPager<DatasetsDataListRes.DatasetsDataListResListItem> listAutoPaging(
      DatasetsDataListParams params) {
    return listAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<DatasetsDataListRes.DatasetsDataListResListItem> listAutoPaging(
      DatasetsDataListParams params, PagerOptions options) {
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
          DatasetsDataListParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          DatasetsDataListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
