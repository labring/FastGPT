package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsListParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsListRes;
import cn.fastgpt.sdk.generated.resources.AsyncDatasetsCollectionsResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous dataset collections service adding offset auto-pagination. */
public final class AsyncDatasetsCollectionsService extends AsyncDatasetsCollectionsResource {
  public AsyncDatasetsCollectionsService(FastGPTTransport transport) {
    super(transport);
  }

  public AutoPager<DatasetsCollectionsListRes.DatasetsCollectionsListResListItem> listAutoPaging(
      DatasetsCollectionsListParams params) {
    return listAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<DatasetsCollectionsListRes.DatasetsCollectionsListResListItem> listAutoPaging(
      DatasetsCollectionsListParams params, PagerOptions options) {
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
          DatasetsCollectionsListParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          DatasetsCollectionsListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
