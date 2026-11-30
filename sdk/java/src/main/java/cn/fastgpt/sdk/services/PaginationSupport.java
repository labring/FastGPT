package cn.fastgpt.sdk.services;

import cn.fastgpt.sdk.JsonField;
import cn.fastgpt.sdk.RequestOptions;
import cn.fastgpt.sdk.pagination.AutoPager;
import cn.fastgpt.sdk.pagination.PagerOptions;

final class PaginationSupport {
  private PaginationSupport() {}

  static PagerOptions safeOptions(PagerOptions options) {
    return options != null ? options : PagerOptions.defaults();
  }

  static RequestOptions requestOptionsOrNone(PagerOptions cfg) {
    return cfg != null && cfg.requestOptions() != null ? cfg.requestOptions() : RequestOptions.none();
  }

  static Integer toIntOrNull(JsonField<Long> field) {
    if (field == null || !field.isPresent() || field.getNullable() == null) {
      return null;
    }
    return Math.toIntExact(field.getNullable());
  }

  static int defaultSize(JsonField<Long> field) {
    if (field == null || !field.isPresent() || field.getNullable() == null) {
      return 0;
    }
    return Math.max(0, field.getNullable().intValue());
  }

  static Integer toTotalInt(Number total) {
    return total == null ? null : total.intValue();
  }

  static int initialOffset(JsonField<Long> offset, JsonField<Long> pageNum, JsonField<Long> pageSize, PagerOptions cfg) {
    int effectiveSize = cfg.effectivePageSize(defaultSize(pageSize));
    return AutoPager.resolveInitialOffset(toIntOrNull(offset), toIntOrNull(pageNum), effectiveSize);
  }
}
