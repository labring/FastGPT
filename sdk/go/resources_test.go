package fastgpt

import (
	"bytes"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestResourcesDualModeMultipartBinaryVoidRawResponseAndOpt(t *testing.T) {
	type capturedReq struct {
		method      string
		path        string
		rawQuery    string
		contentType string
		body        []byte
	}
	var captured []capturedReq

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		captured = append(captured, capturedReq{
			method:      r.Method,
			path:        r.URL.Path,
			rawQuery:    r.URL.RawQuery,
			contentType: r.Header.Get("Content-Type"),
			body:        body,
		})
		w.Header().Set("X-Request-Id", "req-res-1")

		switch {
		case strings.HasSuffix(r.URL.Path, "/v2/chat/completions"):
			var reqBody map[string]any
			_ = json.Unmarshal(body, &reqBody)
			if stream, _ := reqBody["stream"].(bool); stream {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"流式回复\"}}]}\n\ndata: [DONE]\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"cmpl-1","model":"","usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":1},"choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"同步回复"}}]}`)

		case strings.HasSuffix(r.URL.Path, "/core/dataset/collection/batchDownload"):
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write([]byte{0x50, 0x4b, 0x03, 0x04})

		case strings.HasSuffix(r.URL.Path, "/core/chat/history/markRead"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"code":200,"statusText":"","message":"","data":null}`)

		case strings.HasSuffix(r.URL.Path, "/core/dataset/collection/create/localFile"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"code":200,"statusText":"","message":"","data":{"collectionId":"col-1","results":{"insertLen":1}}}`)

		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"code":200,"statusText":"","message":"","data":{"total":0,"list":[]}}`)
		}
	}))
	defer srv.Close()

	client := NewClient(
		WithBaseURL(srv.URL),
		WithAPIKey("fastgpt-personal-key-123456"),
		WithDefaultAppID("68ad85a7463006c963799a05"),
	)

	// 1. Dual-mode CompletionsV2 (rawJson) vs CompletionsV2Stream (SSE) + Opt[bool] false/null + WithRawResponse.
	var syncRaw RawResponse
	syncRes, err := client.Chat.CompletionsV2(
		t.Context(),
		ChatCompletionsV2Params{
			ChatID:            String("c-1"),
			Messages:          Some([]ChatMessage{UserMessage("你好")}),
			Detail:            Bool(false),
			RetainDatasetCite: Null[bool](),
		},
		WithRawResponse(&syncRaw),
	)
	if err != nil {
		t.Fatalf("CompletionsV2() error = %v", err)
	}
	if syncRes.ID != "cmpl-1" || syncRaw.StatusCode != 200 || syncRaw.RequestID != "req-res-1" {
		t.Fatalf("syncRes=%+v syncRaw=%+v", syncRes, syncRaw)
	}
	var syncSent map[string]any
	if err := json.Unmarshal(captured[0].body, &syncSent); err != nil {
		t.Fatalf("unmarshal syncSent: %v", err)
	}
	if syncSent["stream"] != false {
		t.Fatalf("expected stream=false, got %v", syncSent["stream"])
	}
	if v, ok := syncSent["detail"]; !ok || v != false {
		t.Fatalf("expected explicit detail=false, got (%v, %v)", v, ok)
	}
	if v, ok := syncSent["retainDatasetCite"]; !ok || v != nil {
		t.Fatalf("expected explicit retainDatasetCite=null, got (%v, %v)", v, ok)
	}
	if _, hasShowSkill := syncSent["showSkillReferences"]; hasShowSkill {
		t.Fatal("unset Opt[bool] showSkillReferences should be omitted via omitzero")
	}

	var streamRaw RawResponse
	stream, err := client.Chat.CompletionsV2Stream(
		t.Context(),
		ChatCompletionsV2Params{
			ChatID:   String("c-1"),
			Messages: Some([]ChatMessage{UserMessage("你好")}),
		},
		WithRawResponse(&streamRaw),
	)
	if err != nil {
		t.Fatalf("CompletionsV2Stream() error = %v", err)
	}
	streamText, err := stream.FinalText()
	if err != nil || streamText != "流式回复" || streamRaw.StatusCode != 200 {
		t.Fatalf("streamText=%q err=%v raw=%+v", streamText, err, streamRaw)
	}

	// 2. Multipart fileAndJsonData upload (Datasets.Collections.CreateByLocalFile).
	created, err := client.Datasets.Collections.CreateByLocalFile(t.Context(), DatasetsCollectionsCreateByLocalFileParams{
		DatasetID:    "68ad85a7463006c963799a01",
		TrainingType: String("chunk"),
		File: FileUpload{
			Filename:    "readme.md",
			ContentType: "text/markdown",
			Bytes:       []byte("# Markdown Doc"),
		},
	})
	if err != nil {
		t.Fatalf("CreateByLocalFile() error = %v", err)
	}
	if created.CollectionID != "col-1" {
		t.Fatalf("CollectionID = %q, want col-1", created.CollectionID)
	}

	mpReq := captured[2]
	mediaType, mediaParams, err := mime.ParseMediaType(mpReq.contentType)
	if err != nil || !strings.HasPrefix(mediaType, "multipart/form-data") {
		t.Fatalf("unexpected multipart content-type %q (err=%v)", mpReq.contentType, err)
	}
	mr := multipart.NewReader(bytes.NewReader(mpReq.body), mediaParams["boundary"])
	partData := make(map[string]string)
	var gotFilename string
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("multipart NextPart: %v", err)
		}
		contentBytes, _ := io.ReadAll(part)
		partData[part.FormName()] = string(contentBytes)
		if part.FormName() == "file" {
			gotFilename = part.FileName()
		}
	}
	if gotFilename != "readme.md" || partData["file"] != "# Markdown Doc" {
		t.Fatalf("multipart file part = (%q, %q)", gotFilename, partData["file"])
	}
	var mpMeta map[string]any
	if err := json.Unmarshal([]byte(partData["data"]), &mpMeta); err != nil {
		t.Fatalf("unmarshal multipart data JSON: %v", err)
	}
	if mpMeta["datasetId"] != "68ad85a7463006c963799a01" || mpMeta["trainingType"] != "chunk" {
		t.Fatalf("multipart data JSON = %+v", mpMeta)
	}

	// 3. Binary download (Datasets.Collections.BatchDownload).
	dlStream, err := client.Datasets.Collections.BatchDownload(t.Context(), DatasetsCollectionsBatchDownloadParams{
		Ticket: "archive-ticket-123",
	})
	if err != nil {
		t.Fatalf("BatchDownload() error = %v", err)
	}
	defer func() {
		_ = dlStream.Close()
	}()
	zipBytes, err := dlStream.Bytes()
	if err != nil {
		t.Fatalf("BatchDownload().Bytes() error = %v", err)
	}
	if !slices.Equal(zipBytes, []byte{0x50, 0x4b, 0x03, 0x04}) {
		t.Fatalf("zipBytes = %x, want 504b0304", zipBytes)
	}
	if captured[3].method != http.MethodGet || captured[3].rawQuery != "ticket=archive-ticket-123" {
		t.Fatalf("BatchDownload req = %+v", captured[3])
	}

	// 4. Void endpoint (Chat.Histories.MarkRead) + WithRawResponse.
	var voidRaw RawResponse
	if err := client.Chat.Histories.MarkRead(
		t.Context(),
		ChatHistoriesMarkReadParams{ChatID: "chat-1"},
		WithRawResponse(&voidRaw),
	); err != nil {
		t.Fatalf("MarkRead() error = %v", err)
	}
	if voidRaw.StatusCode != 200 || voidRaw.RequestID != "req-res-1" {
		t.Fatalf("voidRaw = %+v", voidRaw)
	}

	// 5. Tri-state Opt[int](0) / Opt[bool](false) / Opt[string]("") / Null[string]() on Datasets.Collections.List.
	_, err = client.Datasets.Collections.List(t.Context(), DatasetsCollectionsListParams{
		DatasetID:  "ds-1",
		Offset:     Int(0),
		Simple:     Bool(false),
		SearchText: String(""),
		ParentID:   Null[string](),
	})
	if err != nil {
		t.Fatalf("Collections.List() error = %v", err)
	}
	var listSent map[string]any
	if err := json.Unmarshal(captured[5].body, &listSent); err != nil {
		t.Fatalf("unmarshal listSent: %v", err)
	}
	if listSent["offset"] != float64(0) || listSent["simple"] != false || listSent["searchText"] != "" {
		t.Fatalf("tri-state zero values not preserved: %+v", listSent)
	}
	if val, ok := listSent["parentId"]; !ok || val != nil {
		t.Fatalf("explicit Null[string] parentId = (%v, %v), want (nil, true)", val, ok)
	}
	if _, hasSort := listSent["sortBy"]; hasSort {
		t.Fatal("unset sortBy should be omitted via omitzero")
	}
}

func TestSealedUnionHelpersAndResponseUnions(t *testing.T) {
	var bodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		bodies = append(bodies, m)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"code":200,"statusText":"","message":"","data":null}`)
	}))
	defer srv.Close()

	client := NewClient(WithBaseURL(srv.URL), WithAPIKey("fastgpt-personal-key-123456"))

	// 1. Sealed request union constructors for delete/update/tags/messages/datasets.
	if err := client.Datasets.Collections.Delete(t.Context(), DeleteCollectionByID("col-1")); err != nil {
		t.Fatalf("Delete(ByID) error = %v", err)
	}
	if err := client.Datasets.Collections.Delete(t.Context(), DeleteCollectionsByIDs("col-1", "col-2")); err != nil {
		t.Fatalf("Delete(ByIDs) error = %v", err)
	}
	if err := client.Datasets.Collections.Delete(t.Context(), DeleteCollectionsByAPIFiles("ds-1", "ext-1")); err != nil {
		t.Fatalf("Delete(ByAPIFiles) error = %v", err)
	}
	if err := client.Datasets.Collections.Update(t.Context(), UpdateCollectionByID("col-1")); err != nil {
		t.Fatalf("Update(ByID) error = %v", err)
	}
	extUpdate := UpdateCollectionByExternalFile("ds-1", "ext-1")
	extUpdate.Name = String("renamed-ext")
	if err := client.Datasets.Collections.Update(t.Context(), extUpdate); err != nil {
		t.Fatalf("Update(ByExternalFile) error = %v", err)
	}

	if bodies[0]["id"] != "col-1" || len(bodies[0]) != 1 {
		t.Fatalf("DeleteByID body = %+v", bodies[0])
	}
	if _, ok := bodies[1]["collectionIds"]; !ok || len(bodies[1]) != 1 {
		t.Fatalf("DeleteByIDs body = %+v", bodies[1])
	}
	if bodies[2]["datasetId"] != "ds-1" || len(bodies[2]) != 2 {
		t.Fatalf("DeleteByAPIFiles body = %+v", bodies[2])
	}
	if bodies[3]["id"] != "col-1" || bodies[4]["externalFileId"] != "ext-1" || bodies[4]["name"] != "renamed-ext" {
		t.Fatalf("Update bodies = %+v / %+v", bodies[3], bodies[4])
	}

	// Verify message, tag, and dataset search union constructors serialize cleanly.
	msgBytes, err := json.Marshal([]ChatMessage{
		SystemMessage("sys"),
		UserMessageParts(TextPart("hi"), ImageURLPart("https://example.com/a.png")),
		AssistantMessage("ok"),
		ToolMessage("tc-1", "result"),
	})
	if err != nil || !strings.Contains(string(msgBytes), `"tool_call_id":"tc-1"`) {
		t.Fatalf("marshal ChatMessage union = (%s, %v)", msgBytes, err)
	}

	tagBytes, err := json.Marshal([]DatasetCollectionTagInput{
		TagName("legacy"),
		TagKV("env", TagString("prod")),
	})
	if err != nil || !strings.Contains(string(tagBytes), `"tag":"env"`) {
		t.Fatalf("marshal tag union = (%s, %v)", tagBytes, err)
	}

	// 2. Response unions & resilient unknown-variant decoding.
	var textContent ChatCompletionsV2ResChoicesItemMessageContent
	if err := json.Unmarshal([]byte(`"plain text"`), &textContent); err != nil {
		t.Fatalf("unmarshal text content: %v", err)
	}
	if !textContent.IsText() || textContent.IsParts() {
		t.Fatalf("unexpected textContent flags")
	}
	if s, ok := textContent.Text(); !ok || s != "plain text" {
		t.Fatalf("Text() = (%q, %v)", s, ok)
	}

	var partsContent ChatCompletionsV2ResChoicesItemMessageContent
	if err := json.Unmarshal([]byte(`[{"text":"hello"}]`), &partsContent); err != nil {
		t.Fatalf("unmarshal parts content: %v", err)
	}
	if !partsContent.IsParts() || partsContent.IsText() {
		t.Fatalf("unexpected partsContent flags")
	}
	if parts, ok := partsContent.Parts(); !ok || len(parts) != 1 || parts[0]["text"] != "hello" {
		t.Fatalf("Parts() = (%+v, %v)", parts, ok)
	}

	var initApp ChatInitRes
	if err := json.Unmarshal([]byte(`{"chatId":"c1","appId":"a1","variables":{},"app":{"name":"Demo","chatConfig":{}}}`), &initApp); err != nil {
		t.Fatalf("unmarshal ChatInitRes: %v", err)
	}
	if appVar, ok := initApp.AsApp(); !ok || appVar.AppID != "a1" {
		t.Fatalf("AsApp() = (%+v, %v)", appVar, ok)
	}
	var initFuture ChatInitRes
	if err := json.Unmarshal([]byte(`{"chatId":"c2","futureField":123}`), &initFuture); err != nil {
		t.Fatalf("unknown future ChatInitRes should not error: %v", err)
	}
	if len(initFuture.RawJSON) == 0 {
		t.Fatal("expected RawJSON preserved on ChatInitRes")
	}

	var modelSummary ModelsSummaryResModelsItem
	if err := json.Unmarshal([]byte(`{"modelId":"m1","status":"deleted"}`), &modelSummary); err != nil {
		t.Fatalf("unmarshal ModelsSummaryResModelsItem: %v", err)
	}
	if del, ok := modelSummary.AsDeleted(); !ok || del.ModelID != "m1" {
		t.Fatalf("AsDeleted() = (%+v, %v)", del, ok)
	}

	var errUnion ChatRecordsGetResponseDataResItemError
	if err := json.Unmarshal([]byte(`{"message":"boom"}`), &errUnion); err != nil {
		t.Fatalf("unmarshal error union object: %v", err)
	}
	if obj, ok := errUnion.Object(); !ok || obj["message"] != "boom" {
		t.Fatalf("Object() = (%+v, %v)", obj, ok)
	}
}

func TestClientSurfaceStrictlyExcludesSystemAndRawRequest(t *testing.T) {
	clientType := reflect.TypeFor[Client]()
	if _, hasSystem := clientType.FieldByName("System"); hasSystem {
		t.Fatal("Client must NOT expose System field")
	}
	for _, fieldName := range []string{"Apps", "Chat", "Datasets", "Models"} {
		if _, ok := clientType.FieldByName(fieldName); !ok {
			t.Fatalf("Client missing expected service field %q", fieldName)
		}
	}
	clientPtrType := reflect.TypeFor[*Client]()
	if _, hasRawReq := clientPtrType.MethodByName("RawRequest"); hasRawReq {
		t.Fatal("*Client must NOT expose RawRequest method")
	}
}

func TestChatQuotesAndDatasetSearchLegacyScoreCompat(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/core/chat/record/getResData"):
			_, _ = io.WriteString(w, `{
				"code": 200,
				"data": [
					{
						"id": "node-1",
						"nodeId": "node-1",
						"moduleType": "datasetSearchNode",
						"moduleName": "知识库检索",
						"quoteList": [
							{
								"id": "q-modern-full",
								"q": "现代正文",
								"a": "现代答案",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"updateTime": "2026-01-01T00:00:00.000Z",
								"sourceName": "modern.md",
								"chunkIndex": 0,
								"score": [{"type": "embedding", "value": 0.91, "index": 0}]
							},
							{
								"id": "q-legacy-full-with-time",
								"q": "带时间历史正文",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"updateTime": "2025-01-01T00:00:00.000Z",
								"sourceName": "legacy-full.md",
								"chunkIndex": 1,
								"score": 0.75
							},
							{
								"id": "q-legacy-full-no-time",
								"q": "无时间历史正文",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"sourceName": "legacy-no-time.md",
								"chunkIndex": 2,
								"score": 0.65
							},
							{
								"id": "q-modern-brief",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"sourceName": "brief.md",
								"chunkIndex": 3,
								"score": [{"type": "reRank", "value": 0.88, "index": 0}]
							},
							{
								"id": "q-legacy-brief",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"sourceName": "legacy-brief.md",
								"chunkIndex": 4,
								"score": 0.9
							},
							{
								"id": "q-legacy-zero",
								"datasetId": "ds-1",
								"collectionId": "col-1",
								"sourceName": "legacy-zero.md",
								"chunkIndex": 5,
								"score": 0
							}
						]
					}
				]
			}`)
		case strings.HasSuffix(r.URL.Path, "/core/chat/record/getRecords_v2"):
			_, _ = io.WriteString(w, `{
				"code": 200,
				"data": {
					"list": [
						{
							"dataId": "ai-1",
							"obj": "AI",
							"value": [{"text": {"content": "answer"}}],
							"totalQuoteList": [
								{
									"id": "q-anchor-legacy-full",
									"q": "锚点历史正文",
									"datasetId": "ds-1",
									"collectionId": "col-1",
									"sourceName": "anchor.md",
									"chunkIndex": 0,
									"score": 0.75
								},
								{
									"id": "q-anchor-legacy-brief",
									"datasetId": "ds-1",
									"collectionId": "col-1",
									"sourceName": "anchor-brief.md",
									"chunkIndex": 1,
									"score": 0.9
								}
							],
							"responseData": [
								{
									"id": "node-anchor-1",
									"nodeId": "node-anchor-1",
									"moduleType": "datasetSearchNode",
									"moduleName": "检索",
									"retrievalResults": [
										{
											"id": "q-ret-legacy-full",
											"q": "检索正文",
											"datasetId": "ds-1",
											"collectionId": "col-1",
											"sourceName": "ret.md",
											"chunkIndex": 0,
											"score": 0.75
										}
									]
								}
							]
						}
					],
					"total": 1,
					"hasMorePrev": false,
					"hasMoreNext": false,
					"prevCursor": null,
					"nextCursor": null
				}
			}`)
		case strings.HasSuffix(r.URL.Path, "/core/dataset/search"):
			_, _ = io.WriteString(w, `{
				"code": 200,
				"data": {
					"list": [
						{
							"id": "ds-item-1",
							"q": "检索问题",
							"datasetId": "ds-1",
							"collectionId": "col-1",
							"updateTime": "2026-01-01T00:00:00.000Z",
							"sourceName": "doc.md",
							"chunkIndex": 0,
							"score": [{"type": "embedding", "value": 0.95, "index": 0}]
						}
					],
					"meta": {
						"durationMs": 12,
						"usingSimilarityFilter": true,
						"usingReRank": false
					}
				}
			}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := NewClient(
		WithBaseURL(srv.URL),
		WithAPIKey("fastgpt-personal-key-123456"),
		WithDefaultAppID("68ad85a7463006c963799a05"),
	)

	// 1. GetResponseData 覆盖：数组版完整/精简引用、带 q + 数值 score（含/不含 updateTime）、无 q + 数值 score（含 0）
	resData, err := client.Chat.Records.GetResponseData(t.Context(), ChatRecordsGetResponseDataParams{
		ChatID: String("chat-1"),
		DataID: "ai-1",
	})
	if err != nil {
		t.Fatalf("GetResponseData() error = %v", err)
	}
	if len(resData) != 1 || len(resData[0].QuoteList) != 6 {
		t.Fatalf("unexpected GetResponseData quotes: %+v", resData)
	}
	quotes := resData[0].QuoteList

	// v0.1.0 公开符号与字段类型兼容验证
	var topScore []ChatQuoteItemScoreItem = quotes[0].Score
	if len(topScore) != 1 || topScore[0].Type != "embedding" || topScore[0].Value != 0.91 {
		t.Fatalf("modern full top Score = %+v", topScore)
	}
	if _, hasLegacy := quotes[0].LegacyScore(); hasLegacy {
		t.Fatal("modern full quote should not report LegacyScore")
	}
	fullModern, ok := quotes[0].AsFull()
	if !ok || fullModern.Q != "现代正文" || fullModern.UpdateTime != "2026-01-01T00:00:00.000Z" || len(fullModern.Score) != 1 {
		t.Fatalf("modern AsFull = (%+v, %v)", fullModern, ok)
	}

	for idx, want := range []struct {
		q          string
		updateTime string
		score      float64
	}{
		{q: "带时间历史正文", updateTime: "2025-01-01T00:00:00.000Z", score: 0.75},
		{q: "无时间历史正文", updateTime: "", score: 0.65},
	} {
		qItem := quotes[idx+1]
		if len(qItem.Score) != 0 {
			t.Fatalf("legacy full quote %d expected empty array Score, got %+v", idx, qItem.Score)
		}
		if s, ok := qItem.LegacyScore(); !ok || s != want.score {
			t.Fatalf("legacy full quote %d LegacyScore = (%v, %v), want (%v, true)", idx, s, ok, want.score)
		}
		if _, isBrief := qItem.AsBrief(); isBrief {
			t.Fatalf("quote %d with q must NOT match AsBrief()", idx)
		}
		fullLegacy, ok := qItem.AsFull()
		if !ok || fullLegacy.Q != want.q || fullLegacy.UpdateTime != want.updateTime || len(fullLegacy.Score) != 0 {
			t.Fatalf("legacy full %d AsFull = (%+v, %v)", idx, fullLegacy, ok)
		}
		if s, ok := fullLegacy.LegacyScore(); !ok || s != want.score {
			t.Fatalf("legacy full %d full.LegacyScore = (%v, %v), want (%v, true)", idx, s, ok, want.score)
		}
	}

	briefModern, ok := quotes[3].AsBrief()
	if !ok || len(briefModern.Score) != 1 || briefModern.Score[0].Type != "reRank" {
		t.Fatalf("modern brief AsBrief = (%+v, %v)", briefModern, ok)
	}
	var briefModernScores []ChatQuoteItemScoreItem = briefModern.Score
	if len(briefModernScores) != 1 {
		t.Fatalf("expected ChatQuoteItemScoreItem slice length 1")
	}

	for idx, wantScore := range []float64{0.9, 0} {
		qItem := quotes[idx+4]
		if _, isFull := qItem.AsFull(); isFull {
			t.Fatalf("brief quote %d must NOT match AsFull()", idx)
		}
		briefLegacy, ok := qItem.AsBrief()
		if !ok || len(briefLegacy.Score) != 0 {
			t.Fatalf("legacy brief %d AsBrief = (%+v, %v)", idx, briefLegacy, ok)
		}
		if s, ok := briefLegacy.LegacyScore(); !ok || s != wantScore {
			t.Fatalf("legacy brief %d LegacyScore = (%v, %v), want (%v, true)", idx, s, ok, wantScore)
		}
		roundTripBytes, err := json.Marshal(briefLegacy)
		if err != nil {
			t.Fatalf("json.Marshal(briefLegacy) error = %v", err)
		}
		var roundTripBrief ChatQuoteItemBrief
		if err := json.Unmarshal(roundTripBytes, &roundTripBrief); err != nil {
			t.Fatalf("json.Unmarshal(roundTripBrief) error = %v", err)
		}
		if s, ok := roundTripBrief.LegacyScore(); !ok || s != wantScore || len(roundTripBrief.Score) != 0 {
			t.Fatalf("roundTripBrief LegacyScore = (%v, %v), Score = %+v, want (%v, true, [])", s, ok, roundTripBrief.Score, wantScore)
		}
	}

	// 2. ListByAnchor 覆盖：totalQuoteList 与嵌入式 responseData 中的带正文数值评分
	anchorRes, err := client.Chat.Records.ListByAnchor(t.Context(), ChatRecordsListByAnchorParams{
		ChatID: String("chat-1"),
	})
	if err != nil {
		t.Fatalf("ListByAnchor() error = %v", err)
	}
	aiItem, ok := anchorRes.List[0].AsAI()
	if !ok || len(aiItem.TotalQuoteList) != 2 || len(aiItem.ResponseData) != 1 {
		t.Fatalf("unexpected ListByAnchor AI item: (%+v, %v)", aiItem, ok)
	}
	anchorFull, ok := aiItem.TotalQuoteList[0].AsFull()
	if !ok || anchorFull.Q != "锚点历史正文" {
		t.Fatalf("anchor full = (%+v, %v)", anchorFull, ok)
	}
	if s, ok := anchorFull.LegacyScore(); !ok || s != 0.75 {
		t.Fatalf("anchor full LegacyScore = (%v, %v)", s, ok)
	}
	anchorBrief, ok := aiItem.TotalQuoteList[1].AsBrief()
	if !ok {
		t.Fatal("expected anchor brief to match AsBrief()")
	}
	if s, ok := anchorBrief.LegacyScore(); !ok || s != 0.9 {
		t.Fatalf("anchor brief LegacyScore = (%v, %v)", s, ok)
	}
	retFull, ok := aiItem.ResponseData[0].RetrievalResults[0].AsFull()
	if !ok || retFull.Q != "检索正文" {
		t.Fatalf("retrievalResults full = (%+v, %v)", retFull, ok)
	}
	if s, ok := retFull.LegacyScore(); !ok || s != 0.75 {
		t.Fatalf("retrievalResults LegacyScore = (%v, %v)", s, ok)
	}

	// 3. 普通数据集检索保持 v0.1.0 []ChatQuoteItemScoreItem 契约
	searchRes, err := client.Datasets.Search(t.Context(), DatasetsSearchParams{
		Scope: DatasetsSearchParamsScope{DatasetIDs: []string{"ds-1"}},
		Query: DatasetsSearchParamsQueryByText{Text: "hello"},
	})
	if err != nil {
		t.Fatalf("Datasets.Search() error = %v", err)
	}
	var dsScores []ChatQuoteItemScoreItem = searchRes.List[0].Score
	if len(dsScores) != 1 || dsScores[0].Value != 0.95 {
		t.Fatalf("Datasets.Search Score = %+v", dsScores)
	}
}
