package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.generated.models.DatasetsListParams;
import cn.fastgpt.sdk.generated.models.DatasetsListRes;
import cn.fastgpt.sdk.generated.resources.DatasetsResource;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;
import cn.fastgpt.sdk.transport.FastGPTTransport;

/**
 * Synchronous datasets service mounted at {@code client.datasets()}, exposing datasets,
 * collections, and data chunk operations with offset auto-pagination.
 */
public final class DatasetsService extends DatasetsResource {
  private final DatasetsCollectionsService collections;
  private final DatasetsDataService data;

  public DatasetsService(FastGPTTransport transport) {
    super(transport);
    this.collections = new DatasetsCollectionsService(transport);
    this.data = new DatasetsDataService(transport);
  }

  @Override
  public DatasetsCollectionsService collections() {
    return collections;
  }

  @Override
  public DatasetsDataService data() {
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
          DatasetsListRes res = list(pageParams, reqOpts);
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        },
        (pageNum, pageSize) -> {
          DatasetsListParams pageParams =
              params.toBuilder().omitOffset().pageNum(pageNum).pageSize(pageSize).build();
          DatasetsListRes res = list(pageParams, reqOpts);
          return new AutoPager.PageSlice<>(res.list(), PaginationSupport.toTotalInt(res.total()));
        });
  }
}
