package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import cn.fastgpt.sdk.generated.models.ChatMessage;
import cn.fastgpt.sdk.generated.models.ChatRecordsGetResponseDataParams;
import cn.fastgpt.sdk.generated.models.ChatRecordsGetResponseDataResItem;
import cn.fastgpt.sdk.generated.models.ChatRecordsListByAnchorParams;
import cn.fastgpt.sdk.generated.models.ChatRecordsListByAnchorRes;
import cn.fastgpt.sdk.generated.models.DatasetTagInput;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsDeleteParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsUpdateParams;
import cn.fastgpt.sdk.generated.models.DatasetsSearchRes;
import cn.fastgpt.sdk.generated.resources.OperationSpecs;
import cn.fastgpt.sdk.transport.JsonCodec;
import cn.fastgpt.sdk.transport.OperationSpec;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class ResourcesContractTest {

  @Test
  void operationSpecsCoverAllEndpointsAndPreserveNonRetryable() throws Exception {
    List<OperationSpec> specs = new ArrayList<>();
    for (Field field : OperationSpecs.class.getDeclaredFields()) {
      if (Modifier.isStatic(field.getModifiers()) && field.getType() == OperationSpec.class) {
        specs.add((OperationSpec) field.get(null));
      }
    }
    assertEquals(47, specs.size());
    assertFalse(OperationSpecs.DATASETS_COLLECTIONS_BATCH_DOWNLOAD.retryable());
    assertEquals(
        OperationSpec.ResponseMode.BINARY,
        OperationSpecs.DATASETS_COLLECTIONS_BATCH_DOWNLOAD.responseMode());
    assertEquals(
        OperationSpec.RequestContentType.MULTIPART,
        OperationSpecs.DATASETS_COLLECTIONS_CREATE_BY_LOCAL_FILE.contentType());
  }

  @Test
  void sealedRequestUnionsSerializeCleanlyAndClientWiresAllServices() throws Exception {
    String delById =
        JsonCodec.writeValueAsString(DatasetsCollectionsDeleteParams.byId("col_123"));
    assertEquals("{\"id\":\"col_123\"}", delById);

    String delByApi =
        JsonCodec.writeValueAsString(
            DatasetsCollectionsDeleteParams.byApiFiles("ds_1", List.of("f1", "f2")));
    assertTrue(delByApi.contains("\"datasetId\":\"ds_1\""));
    assertTrue(delByApi.contains("\"apiFileIds\":[\"f1\",\"f2\"]"));

    String updateExternal =
        JsonCodec.writeValueAsString(
            DatasetsCollectionsUpdateParams.byExternalFileBuilder()
                .datasetId("ds_1")
                .externalFileId("ext_1")
                .name("Renamed")
                .tags(List.of(DatasetTagInput.ofName("kb"), DatasetTagInput.ofKeyValue("env", "prod")))
                .build());
    assertTrue(updateExternal.contains("\"externalFileId\":\"ext_1\""));
    assertTrue(updateExternal.contains("\"kb\""));

    String userMsg = JsonCodec.writeValueAsString(ChatMessage.user("Hello"));
    assertTrue(userMsg.contains("\"role\":\"user\""));
    assertTrue(userMsg.contains("\"content\":\"Hello\""));

    try (FastGPTClient client = FastGPTClient.builder().apiKey("fastgpt-contract-key-12345").build()) {
      assertNotNull(client.apps());
      assertNotNull(client.apps().logs());
      assertNotNull(client.chat());
      assertNotNull(client.chat().histories());
      assertNotNull(client.chat().records());
      assertNotNull(client.chat().feedbacks());
      assertNotNull(client.chat().interactive());
      assertNotNull(client.datasets());
      assertNotNull(client.datasets().collections());
      assertNotNull(client.datasets().data());
      assertNotNull(client.models());

      try (FastGPTClient copy = client.withOptions(b -> b.defaultAppId("app_2"))) {
        assertEquals("app_2", copy.options().defaultAppId());
        assertNull(client.options().defaultAppId());
      }
      try (FastGPTAsyncClient async = client.async()) {
        assertNotNull(async.apps().logs());
        assertNotNull(async.chat().interactive());
        assertNotNull(async.datasets().collections());
        assertNotNull(async.models());
      }
    }
  }

  @Test
  void outputUnionsGateAsBranchWithSharedLiteralAndActionPredicates() throws Exception {
    var textPart =
        JsonCodec.treeToValue(
            JsonCodec.readTree("{\"type\":\"text\",\"text\":\"hello\"}"),
            ChatRecordsListByAnchorRes
                .ChatRecordsListByAnchorResListItemAiValueItemInputContextContentListItem.class);
    assertTrue(textPart.isText());
    assertTrue(textPart.asText().isPresent());
    assertFalse(textPart.isImageUrl());
    assertTrue(textPart.asImageUrl().isEmpty());

    var cancelSelect =
        JsonCodec.treeToValue(
            JsonCodec.readTree("{\"type\":\"workflowBuilderPreview\",\"action\":\"cancel\"}"),
            ChatRecordsListByAnchorRes.ChatRecordsListByAnchorResListItemHumanValueItemSelect.class);
    assertFalse(cancelSelect.isWorkflowBuilderPreviewConfirm());
    assertTrue(cancelSelect.asWorkflowBuilderPreviewConfirm().isEmpty());
    assertTrue(cancelSelect.isWorkflowBuilderPreviewCancel());
    assertTrue(cancelSelect.asWorkflowBuilderPreviewCancel().isPresent());
    assertFalse(cancelSelect.isWorkflowBuilderPreviewRevise());
    assertTrue(cancelSelect.asWorkflowBuilderPreviewRevise().isEmpty());
  }

  @Test
  void chatQuotesPreserveV010ScoreListSignaturesAndSupportLegacyFullAndBriefNumericScores()
      throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/api/core/chat/record/getResData",
        ex -> {
          byte[] body =
              ("{\"code\":200,\"data\":[{\"id\":\"node-1\",\"nodeId\":\"node-1\",\"moduleType\":\"datasetSearchNode\",\"moduleName\":\"检索\",\"quoteList\":["
                      + "{\"id\":\"q1\",\"q\":\"带正文历史评分\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"a.md\",\"chunkIndex\":0,\"score\":0.75},"
                      + "{\"id\":\"q1z\",\"q\":\"零分历史评分\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"z.md\",\"chunkIndex\":1,\"score\":0},"
                      + "{\"id\":\"q2\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"b.md\",\"chunkIndex\":2,\"score\":0.9},"
                      + "{\"id\":\"q3\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"c.md\",\"chunkIndex\":3,\"score\":[{\"type\":\"embedding\",\"value\":0.88,\"index\":0}]}"
                      + "]}]}")
                  .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, body.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
          }
        });
    server.createContext(
        "/api/core/chat/record/getRecords_v2",
        ex -> {
          byte[] body =
              ("{\"code\":200,\"data\":{\"list\":[{\"dataId\":\"ai-1\",\"obj\":\"AI\",\"value\":[],\"totalQuoteList\":["
                      + "{\"id\":\"q4\",\"q\":\"锚点正文\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"d.md\",\"chunkIndex\":0,\"score\":0.75},"
                      + "{\"id\":\"q5\",\"datasetId\":\"d1\",\"collectionId\":\"c1\",\"sourceName\":\"e.md\",\"chunkIndex\":1,\"score\":[{\"type\":\"reRank\",\"value\":0.95,\"index\":0}]}"
                      + "]}],\"total\":1,\"hasMorePrev\":false,\"hasMoreNext\":false,\"prevCursor\":null,\"nextCursor\":null}}")
                  .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, body.length);
          try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
          }
        });
    server.start();

    try (FastGPTClient client =
        FastGPTClient.builder()
            .baseUrl("http://127.0.0.1:" + server.getAddress().getPort() + "/api")
            .apiKey("fastgpt-quote-key-123456")
            .defaultAppId("app-1")
            .build()) {
      List<ChatRecordsGetResponseDataResItem> resData =
          client
              .chat()
              .records()
              .getResponseData(
                  ChatRecordsGetResponseDataParams.builder().chatId("c1").dataId("ai-1").build());
      var quotes = resData.get(0).quoteList();
      assertEquals(4, quotes.size());

      assertTrue(quotes.get(0).isVariant1());
      var fullLegacy = quotes.get(0).asVariant1().orElseThrow();
      assertEquals("带正文历史评分", fullLegacy.q());
      List<ChatRecordsGetResponseDataResItem.ChatRecordsGetResponseDataResItemQuoteListItemVariant1ScoreItem>
          fullLegacyScores = fullLegacy.score();
      assertEquals(0, fullLegacyScores.size());
      assertEquals(0.75, fullLegacy.legacyScore().orElseThrow());
      var fullLegacyRoundTripJson = JsonCodec.readTree(JsonCodec.writeValueAsString(fullLegacy));
      assertTrue(fullLegacyRoundTripJson.get("score").isNumber());
      assertEquals(0.75, fullLegacyRoundTripJson.get("score").asDouble());

      var fullZeroLegacy = quotes.get(1).asVariant1().orElseThrow();
      assertEquals("零分历史评分", fullZeroLegacy.q());
      assertEquals(0, fullZeroLegacy.score().size());
      assertEquals(0.0, fullZeroLegacy.legacyScore().orElseThrow());
      var fullZeroRoundTripJson = JsonCodec.readTree(JsonCodec.writeValueAsString(fullZeroLegacy));
      assertTrue(fullZeroRoundTripJson.get("score").isNumber());
      assertEquals(0.0, fullZeroRoundTripJson.get("score").asDouble());
      var fullZeroRoundTrip =
          JsonCodec.treeToValue(
              fullZeroRoundTripJson,
              ChatRecordsGetResponseDataResItem.ChatRecordsGetResponseDataResItemQuoteListItemVariant1.class);
      assertEquals(0.0, fullZeroRoundTrip.legacyScore().orElseThrow());
      assertEquals(0, fullZeroRoundTrip.score().size());

      var briefLegacy = quotes.get(2).asVariant2().orElseThrow();
      List<ChatRecordsGetResponseDataResItem.ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem>
          briefLegacyScores = briefLegacy.score();
      assertEquals(0, briefLegacyScores.size());
      assertEquals(0.9, briefLegacy.legacyScore().orElseThrow());
      var briefLegacyRoundTripJson = JsonCodec.readTree(JsonCodec.writeValueAsString(briefLegacy));
      assertTrue(briefLegacyRoundTripJson.get("score").isNumber());
      assertEquals(0.9, briefLegacyRoundTripJson.get("score").asDouble());

      var briefModern = quotes.get(3).asVariant2().orElseThrow();
      List<ChatRecordsGetResponseDataResItem.ChatRecordsGetResponseDataResItemQuoteListItemVariant2ScoreItem>
          briefModernScores = briefModern.score();
      assertEquals(1, briefModernScores.size());
      assertEquals(0.88, briefModernScores.get(0).value());
      assertTrue(briefModern.legacyScore().isEmpty());
      var briefModernRoundTripJson = JsonCodec.readTree(JsonCodec.writeValueAsString(briefModern));
      assertTrue(briefModernRoundTripJson.get("score").isArray());
      assertEquals(1, briefModernRoundTripJson.get("score").size());
      assertEquals(0.88, briefModernRoundTripJson.get("score").get(0).get("value").asDouble());

      var anchorRes =
          client.chat().records().listByAnchor(ChatRecordsListByAnchorParams.builder().chatId("c1").build());
      var ai = anchorRes.list().get(0).asAi().orElseThrow();
      var anchorFull = ai.totalQuoteList().get(0).asVariant1().orElseThrow();
      assertEquals("锚点正文", anchorFull.q());
      assertEquals(0.75, anchorFull.legacyScore().orElseThrow());

      var anchorBrief = ai.totalQuoteList().get(1).asVariant2().orElseThrow();
      List<ChatRecordsListByAnchorRes.ChatRecordsListByAnchorResListItemAiTotalQuoteListItemVariant2ScoreItem>
          anchorBriefScores = anchorBrief.score();
      assertEquals(1, anchorBriefScores.size());
      assertEquals(0.95, anchorBriefScores.get(0).value());
    } finally {
      server.stop(0);
    }

    DatasetsSearchRes searchRes =
        JsonCodec.treeToValue(
            JsonCodec.readTree(
                "{\"list\":[{\"id\":\"d1\",\"q\":\"Q\",\"datasetId\":\"ds\",\"collectionId\":\"col\",\"updateTime\":\"2026-01-01T00:00:00.000Z\",\"sourceName\":\"doc.md\",\"chunkIndex\":0,\"score\":[{\"type\":\"embedding\",\"value\":0.92,\"index\":0}]}],\"meta\":{\"durationMs\":5,\"usingSimilarityFilter\":true,\"usingReRank\":false}}"),
            DatasetsSearchRes.class);
    List<DatasetsSearchRes.DatasetsSearchResListItemScoreItem> dsScores =
        searchRes.list().get(0).score();
    assertEquals(1, dsScores.size());
    assertEquals(0.92, dsScores.get(0).value());
  }
}
