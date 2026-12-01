package cn.fastgpt.sdk.generated.resources;

import cn.fastgpt.sdk.transport.OperationSpec;
import java.util.List;

/** Generated operation metadata table derived from the FastGPT OpenAPI IR. */
public final class OperationSpecs {
  private OperationSpecs() {}

  public static final OperationSpec APPS_LOGS_GET_CHART_DATA =
      new OperationSpec(
          "apps.logs.getChartData",
          "POST",
          "/proApi/core/app/logs/getChartData",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");

  public static final OperationSpec APPS_LOGS_GET_TOTAL_DATA =
      new OperationSpec(
          "apps.logs.getTotalData",
          "GET",
          "/proApi/core/app/logs/getTotalData",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("appId"),
          OperationSpec.ContextCarrier.QUERY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");

  public static final OperationSpec APPS_LOGS_LIST_USERS =
      new OperationSpec(
          "apps.logs.listUsers",
          "POST",
          "/core/app/logs/getUsers",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");

  public static final OperationSpec APPS_LOGS_SEARCH =
      new OperationSpec(
          "apps.logs.search",
          "POST",
          "/core/app/logs/search",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_COMPLETIONS_V2 =
      new OperationSpec(
          "chat.completionsV2",
          "POST",
          "/v2/chat/completions",
          OperationSpec.ResponseMode.RAW_JSON,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_FEEDBACKS_UPDATE_USER =
      new OperationSpec(
          "chat.feedbacks.updateUser",
          "POST",
          "/core/chat/feedback/updateUserFeedback",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_BATCH_DELETE =
      new OperationSpec(
          "chat.histories.batchDelete",
          "POST",
          "/core/chat/history/batchDelete",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_CLEAR =
      new OperationSpec(
          "chat.histories.clear",
          "DELETE",
          "/core/chat/history/clearHistories",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("appId", "customUid", "authProxy"),
          OperationSpec.ContextCarrier.QUERY,
          OperationSpec.ContextCarrier.QUERY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_DELETE =
      new OperationSpec(
          "chat.histories.delete",
          "DELETE",
          "/core/chat/history/delHistory",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("appId", "chatId", "customUid", "authProxy"),
          OperationSpec.ContextCarrier.QUERY,
          OperationSpec.ContextCarrier.QUERY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_GET_STATUS =
      new OperationSpec(
          "chat.histories.getStatus",
          "POST",
          "/core/chat/history/getHistoryStatus",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_LIST =
      new OperationSpec(
          "chat.histories.list",
          "POST",
          "/core/chat/history/getHistories",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_MARK_READ =
      new OperationSpec(
          "chat.histories.markRead",
          "POST",
          "/core/chat/history/markRead",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_HISTORIES_UPDATE =
      new OperationSpec(
          "chat.histories.update",
          "PUT",
          "/core/chat/history/updateHistory",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_INIT =
      new OperationSpec(
          "chat.init",
          "GET",
          "/core/chat/init",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("appId", "chatId", "loadCustomFeedbacks", "customUid", "authProxy"),
          OperationSpec.ContextCarrier.QUERY,
          OperationSpec.ContextCarrier.QUERY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_DELETE =
      new OperationSpec(
          "chat.records.delete",
          "DELETE",
          "/core/chat/record/delete",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_GET_COLLECTION_QUOTES =
      new OperationSpec(
          "chat.records.getCollectionQuotes",
          "POST",
          "/core/chat/record/getCollectionQuote",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_GET_QUOTES =
      new OperationSpec(
          "chat.records.getQuotes",
          "POST",
          "/core/chat/record/getQuote",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_GET_RESPONSE_DATA =
      new OperationSpec(
          "chat.records.getResponseData",
          "GET",
          "/core/chat/record/getResData",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("appId", "chatId", "dataId", "customUid", "authProxy"),
          OperationSpec.ContextCarrier.QUERY,
          OperationSpec.ContextCarrier.QUERY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_LIST =
      new OperationSpec(
          "chat.records.list",
          "POST",
          "/core/chat/record/getPaginationRecords",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_RECORDS_LIST_BY_ANCHOR =
      new OperationSpec(
          "chat.records.listByAnchor",
          "POST",
          "/core/chat/record/getRecords_v2",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec CHAT_STOP =
      new OperationSpec(
          "chat.stop",
          "POST",
          "/v2/chat/stop",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.BODY,
          true,
          true,
          true,
          "file");

  public static final OperationSpec DATASETS_BATCH_DELETE =
      new OperationSpec(
          "datasets.batchDelete",
          "POST",
          "/core/dataset/batch/delete",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_BATCH_MOVE =
      new OperationSpec(
          "datasets.batchMove",
          "POST",
          "/core/dataset/batch/move",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_BATCH_DOWNLOAD =
      new OperationSpec(
          "datasets.collections.batchDownload",
          "GET",
          "/core/dataset/collection/batchDownload",
          OperationSpec.ResponseMode.BINARY,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("ticket"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          false,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_CREATE =
      new OperationSpec(
          "datasets.collections.create",
          "POST",
          "/core/dataset/collection/create",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_CREATE_BY_LINK =
      new OperationSpec(
          "datasets.collections.createByLink",
          "POST",
          "/core/dataset/collection/create/link",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_CREATE_BY_LOCAL_FILE =
      new OperationSpec(
          "datasets.collections.createByLocalFile",
          "POST",
          "/core/dataset/collection/create/localFile",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.MULTIPART,
          OperationSpec.MultipartMode.FILE_AND_JSON_DATA,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_CREATE_BY_TEXT =
      new OperationSpec(
          "datasets.collections.createByText",
          "POST",
          "/core/dataset/collection/create/text",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_DELETE =
      new OperationSpec(
          "datasets.collections.delete",
          "POST",
          "/core/dataset/collection/delete",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_DETAIL =
      new OperationSpec(
          "datasets.collections.detail",
          "GET",
          "/core/dataset/collection/detail",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("id"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_GET_DOWNLOAD_TICKET =
      new OperationSpec(
          "datasets.collections.getDownloadTicket",
          "POST",
          "/core/dataset/collection/getDownloadTicket",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_LIST =
      new OperationSpec(
          "datasets.collections.list",
          "POST",
          "/core/dataset/collection/listV2",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_COLLECTIONS_UPDATE =
      new OperationSpec(
          "datasets.collections.update",
          "POST",
          "/core/dataset/collection/update",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_CREATE =
      new OperationSpec(
          "datasets.create",
          "POST",
          "/core/dataset/create",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DATA_DELETE =
      new OperationSpec(
          "datasets.data.delete",
          "DELETE",
          "/core/dataset/data/delete",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("id"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DATA_DETAIL =
      new OperationSpec(
          "datasets.data.detail",
          "GET",
          "/core/dataset/data/detail",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("id"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DATA_LIST =
      new OperationSpec(
          "datasets.data.list",
          "POST",
          "/core/dataset/data/v2/list",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DATA_PUSH_BATCH =
      new OperationSpec(
          "datasets.data.pushBatch",
          "POST",
          "/core/dataset/data/pushData",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DATA_UPDATE =
      new OperationSpec(
          "datasets.data.update",
          "PUT",
          "/core/dataset/data/update",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DELETE =
      new OperationSpec(
          "datasets.delete",
          "DELETE",
          "/core/dataset/delete",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("id"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_DETAIL =
      new OperationSpec(
          "datasets.detail",
          "GET",
          "/core/dataset/detail",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("id"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_LIST =
      new OperationSpec(
          "datasets.list",
          "POST",
          "/core/dataset/listV2",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_SEARCH =
      new OperationSpec(
          "datasets.search",
          "POST",
          "/core/dataset/search",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec DATASETS_UPDATE =
      new OperationSpec(
          "datasets.update",
          "PUT",
          "/core/dataset/update",
          OperationSpec.ResponseMode.VOID,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec MODELS_CATALOG =
      new OperationSpec(
          "models.catalog",
          "GET",
          "/core/ai/model/catalog",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of("version", "includeSourceMember", "orderBy"),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec MODELS_LIST =
      new OperationSpec(
          "models.list",
          "GET",
          "/core/ai/model/list",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.NONE,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.NONE,
          OperationSpec.ContextCarrier.NONE,
          false,
          false,
          true,
          "file");

  public static final OperationSpec MODELS_SUMMARY =
      new OperationSpec(
          "models.summary",
          "POST",
          "/core/ai/model/summary",
          OperationSpec.ResponseMode.ENVELOPE,
          OperationSpec.RequestContentType.JSON,
          OperationSpec.MultipartMode.NONE,
          List.of(),
          List.of(),
          OperationSpec.ContextCarrier.BODY,
          OperationSpec.ContextCarrier.NONE,
          false,
          true,
          true,
          "file");
}
