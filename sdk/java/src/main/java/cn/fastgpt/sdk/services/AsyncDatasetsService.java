package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.DatasetsListParams;
import cn.fastgpt.sdk.generated.models.DatasetsListRes;
import cn.fastgpt.sdk.generated.resources.AsyncDatasetsResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/** Asynchronous datasets service mounted at {@code asyncClient.datasets()}. */
public final class AsyncDatasetsService extends AsyncDatasetsResource {
  private final AsyncDatasetsCollectionsService collections;
  private final AsyncDatasetsDataService data;

  public AsyncDatasetsService(FastGPTTransport transport) {
    super(transport);
    this.collections = new AsyncDatasetsCollectionsService(transport);
    this.data = new AsyncDatasetsDataService(transport);
  }

  @Override
  public AsyncDatasetsCollectionsService collections() {
    return collections;
  }

  @Override
  public AsyncDatasetsDataService data() {
    return data;
  }

  public AutoPager<DatasetsListRes.DatasetsListResListItem> listAutoPaging(
      DatasetsListParams params) {
    return listAutoPaging(params, PagerOptions.defaults());
  }

  public AutoPager<DatasetsListRes.DatasetsListResListItem> listAutoPaging(
      DatasetsListParams params, PagerOptions options) {
    PagerOptions cfg = PaginationSupport.safeOptions(options);
    RequestOptions reqOpts = PaginationSupport.requestOptionsOrNone(cfg);

    return PaginationSupport.offsetOrPageNum(
        params.offset(),
        params.pageNum(),
        params.pageSize(),
        cfg,
        (offset, pageSize) -> {
          DatasetsListParams pageParams =
              params.toBuilder().omitPageNum().offset(offset).pageSize(pageSize).build();
          DatasetsListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        },
        (pageNum, pageSize) -> {
          DatasetsListParams pageParams =
              params.toBuilder().omitOffset().pageNum(pageNum).pageSize(pageSize).build();
          DatasetsListRes res = list(pageParams, reqOpts).join();
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
