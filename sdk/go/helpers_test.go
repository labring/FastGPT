package fastgpt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestInteractiveDetectionStatusAndReply(t *testing.T) {
	var sentBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBytes, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatalf("read request body: %v", err)
		}
		var body map[string]any
		if err := json.Unmarshal(rawBytes, &body); err != nil {
			t.Fatalf("unmarshal request body: %v", err)
		}
		sentBodies = append(sentBodies, body)

		if streamFlag, _ := body["stream"].(bool); streamFlag {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"恢复流完成\"}}]}\n\ndata: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-resume","model":"","usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":1},"choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"已继续执行完成"}}]}`)
	}))
	defer srv.Close()

	client := NewClient(
		WithBaseURL(srv.URL),
		WithAPIKey("fastgpt-app-key-123456"),
	)

	// 1. Extract flat userSelect from typed ChatCompletionsV2Res (status / interruptId omitted on non-streaming).
	completionJSON := []byte(`{"id":"cmpl-1","model":"","usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":1},"choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":[{"interactive":{"type":"userSelect","params":{"description":"请选择审批路径","userSelectOptions":[{"key":"opt1","value":"通过"},{"key":"opt2","value":"驳回"}]}}}]}}]}`)
	var nonStreamCompletion ChatCompletionsV2Res
	if err := json.Unmarshal(completionJSON, &nonStreamCompletion); err != nil {
		t.Fatalf("unmarshal ChatCompletionsV2Res: %v", err)
	}

	prompt := client.Chat.Interactive.ExtractInteractive(&nonStreamCompletion)
	if !client.Chat.Interactive.IsInteractivePending(&nonStreamCompletion) || !IsUserSelectInteractive(prompt) || IsUserInputInteractive(prompt) {
		t.Fatalf("unexpected userSelect prompt: %+v", prompt)
	}
	if prompt.InterruptID != "" || prompt.Status != "" || prompt.Raw != nil || prompt.UserSelect.UserSelectOptions[0].Value != "通过" {
		t.Fatalf("unexpected userSelect fields: %+v", prompt)
	}
	if opts, ok := prompt.Params["userSelectOptions"].([]any); !ok || len(opts) != 2 {
		t.Fatalf("expected public Params[userSelectOptions] on known flat card, got %+v", prompt.Params)
	}

	// 2. Cover remaining 4 flat types, pointer *ChatSSEInteractiveEvent, status fail-closed, and unknown degradation.
	formPrompt := ExtractInteractive([]byte(`{"type":"userInput","interruptId":"int_form_01","status":"pending","params":{"description":"填写信息","inputForm":[{"key":"project","type":"input"}]}}`))
	if !IsUserInputInteractive(formPrompt) || !IsInteractivePending(formPrompt) || formPrompt.InterruptID != "int_form_01" {
		t.Fatalf("expected pending userInput interactive, got %+v", formPrompt)
	}
	if got := ExtractInteractive(&ChatSSEInteractiveEvent{Interactive: formPrompt}); !IsUserInputInteractive(got) || got.InterruptID != "int_form_01" {
		t.Fatalf("expected *ChatSSEInteractiveEvent extraction, got %+v", got)
	}
	submittedForm := ExtractInteractive([]byte(`{"type":"userInput","interruptId":"int_form_02","status":"submitted","params":{"inputForm":[{"key":"project"}],"submitted":true}}`))
	if !IsUserInputInteractive(submittedForm) || submittedForm.UserInput.Submitted == nil || !*submittedForm.UserInput.Submitted || IsInteractivePending(submittedForm) {
		t.Fatalf("expected submitted userInput card to preserve submitted=true and be non-pending, got %+v", submittedForm)
	}
	if nullPause := ExtractInteractive([]byte(`{"type":"paymentPause","params":{"description":null}}`)); !IsPaymentPauseInteractive(nullPause) {
		t.Fatalf("expected paymentPause with null description, got %+v", nullPause)
	}

	for _, status := range []string{"submitted", "expired", "future_terminal_state"} {
		pause := ExtractInteractive([]byte(`{"type":"paymentPause","interruptId":"int_pay_01","status":"` + status + `","params":{"description":"余额不足"}}`))
		if !IsPaymentPauseInteractive(pause) || IsInteractivePending(pause) {
			t.Fatalf("expected non-pending paymentPause for status %q, got %+v", status, pause)
		}
	}

	if ask := ExtractInteractive([]byte(`{"type":"agentAsk","interruptId":"int_ask_01","status":"pending","params":{"toolCallId":"call_1","arguments":"{\"q\":\"env?\"}"}}`)); !IsAgentAskInteractive(ask) || ask.AgentAsk.ToolCallID != "call_1" {
		t.Fatalf("expected agentAsk interactive, got %+v", ask)
	}
	if prev := ExtractInteractive([]byte(`{"type":"workflowBuilderPreview","interruptId":"int_prev_01","status":"submitted","params":{"toolCallId":"call_2","arguments":"{\"nodes\":[]}"}}`)); !IsWorkflowBuilderPreviewInteractive(prev) || IsInteractivePending(prev) {
		t.Fatalf("expected submitted workflowBuilderPreview, got %+v", prev)
	}

	unknownPrompt := client.Chat.Interactive.ExtractInteractive([]byte(`{"interactive":{"type":"futureCustomNode","interruptId":"int_unk_01","status":"expired","params":{"step":1}}}`))
	if unknownPrompt == nil || unknownPrompt.Type != InteractiveTypeUnknown || unknownPrompt.RawType != "futureCustomNode" || IsInteractivePending(unknownPrompt) || unknownPrompt.Params["step"] != float64(1) {
		t.Fatalf("unexpected unknownPrompt: %+v", unknownPrompt)
	}
	malformed := ExtractInteractive([]byte(`{"type":"userSelect","interruptId":"   ","status":"   ","params":{"userSelectOptions":"invalid"}}`))
	if malformed == nil || malformed.Type != InteractiveTypeUnknown || malformed.InterruptID != "" || malformed.Status != "" {
		t.Fatalf("expected malformed userSelect to degrade with blank meta omitted, got %+v", malformed)
	}

	// Non-interactive inputs (SSE events, content parts, plain completions) return nil; typed envelopes fall through to choices.
	for _, nonInteractive := range []any{
		ChatSSEAnswerEvent{TextDelta: "hi"},
		&ChatSSEAnswerEvent{TextDelta: "hi"},
		[]byte(`{"type":"answer","textDelta":"hi"}`),
		[]byte(`{"type":"text","text":{"content":"hi"}}`),
		[]byte(`{"choices":[{"message":{"content":"普通回复"}}]}`),
	} {
		if got := client.Chat.Interactive.ExtractInteractive(nonInteractive); got != nil || client.Chat.Interactive.IsInteractivePending(nonInteractive) {
			t.Fatalf("expected nil/non-pending for %#v, got %+v", nonInteractive, got)
		}
	}
	if env := ExtractInteractive([]byte(`{"type":"chat.completion","choices":[{"message":{"content":[{"interactive":{"type":"paymentPause","params":{"description":"余额不足"}}}]}}]}`)); !IsPaymentPauseInteractive(env) {
		t.Fatalf("expected choices extraction from typed envelope, got %+v", env)
	}

	// 3. ReplyUserSelect / ReplyUserForm (sync + stream) omit blank interruptId and forward valid interruptId.
	res1, err := client.Chat.Interactive.ReplyUserSelect(t.Context(), ReplyUserSelectParams{ChatID: "c-interactive", Value: "通过", InterruptID: prompt.InterruptID})
	if err != nil {
		t.Fatalf("ReplyUserSelect() error = %v", err)
	}
	if text, ok := res1.Choices[0].Message.Content.Text(); !ok || text != "已继续执行完成" {
		t.Fatalf("unexpected reply text: (%q, %v)", text, ok)
	}
	stream1, err := client.Chat.Interactive.ReplyUserSelectStream(t.Context(), ReplyUserSelectParams{ChatID: "c-interactive", Value: "通过", InterruptID: "int_sel_01"})
	if err != nil {
		t.Fatalf("ReplyUserSelectStream() error = %v", err)
	}
	if text, err := stream1.FinalText(); err != nil || text != "恢复流完成" {
		t.Fatalf("ReplyUserSelectStream FinalText = (%q, %v)", text, err)
	}
	if _, err := client.Chat.Interactive.ReplyUserForm(t.Context(), ReplyUserFormParams{ChatID: "c-interactive", Values: map[string]any{"project": "FastGPT", "budget": 1000}, InterruptID: formPrompt.InterruptID}); err != nil {
		t.Fatalf("ReplyUserForm() error = %v", err)
	}
	stream2, err := client.Chat.Interactive.ReplyUserFormStream(t.Context(), ReplyUserFormParams{ChatID: "c-interactive", Values: map[string]any{"ok": true}, InterruptID: "   "})
	if err != nil {
		t.Fatalf("ReplyUserFormStream() error = %v", err)
	}
	if text, err := stream2.FinalText(); err != nil || text != "恢复流完成" {
		t.Fatalf("ReplyUserFormStream FinalText = (%q, %v)", text, err)
	}

	if gotStream, _ := sentBodies[0]["stream"].(bool); gotStream {
		t.Fatal("ReplyUserSelect should send stream=false")
	}
	for _, idx := range []int{0, 3} {
		if _, has := sentBodies[idx]["interruptId"]; has {
			t.Fatalf("sentBodies[%d] should omit blank interruptId: %+v", idx, sentBodies[idx])
		}
	}
	if sentBodies[1]["interruptId"] != "int_sel_01" || sentBodies[2]["interruptId"] != "int_form_01" {
		t.Fatalf("unexpected forwarded interruptIds: %+v / %+v", sentBodies[1], sentBodies[2])
	}
	var decodedForm map[string]any
	msgs, _ := sentBodies[2]["messages"].([]any)
	msg0, _ := msgs[0].(map[string]any)
	if err := json.Unmarshal([]byte(msg0["content"].(string)), &decodedForm); err != nil || decodedForm["project"] != "FastGPT" || decodedForm["budget"] != float64(1000) {
		t.Fatalf("decoded form values = %+v, err = %v", decodedForm, err)
	}
}

func TestAutoPaginationOffsetPageNumAndCursor(t *testing.T) {
	// 1. Offset pagination across Datasets.Data.ListAutoPaging (Pages, All, Collect, Next/Current/Err, WithPageSize, WithMaxItems, WithMaxPages).
	allChunks := make([]map[string]any, 5)
	for i := range 5 {
		allChunks[i] = map[string]any{
			"_id":       "chunk-" + string(rune('1'+i)),
			"datasetId": "ds-1",
			"q":         "Q",
			"a":         "A",
		}
	}
	var requestedOffsets []int
	var lastPagerHeader string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := r.Header.Get("X-Pager-Test"); h != "" {
			lastPagerHeader = h
		}
		w.Header().Set("Content-Type", "application/json")
		rawBytes, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(rawBytes, &body)

		switch {
		case strings.HasSuffix(r.URL.Path, "/core/dataset/data/v2/list"):
			off := int(body["offset"].(float64))
			ps := int(body["pageSize"].(float64))
			requestedOffsets = append(requestedOffsets, off)
			end := min(off+ps, len(allChunks))
			var slice []map[string]any
			if off < len(allChunks) {
				slice = allChunks[off:end]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"total": len(allChunks),
					"list":  slice,
				},
			})

		case strings.HasSuffix(r.URL.Path, "/core/app/logs/search"):
			if body["cursor"] == nil {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 200,
					"data": map[string]any{
						"list": []map[string]any{
							{"_id": "log-1", "chatId": "c1", "updateTime": "2026-01-02T00:00:00.000Z", "source": "api"},
							{"_id": "log-2", "chatId": "c2", "updateTime": "2026-01-01T00:00:00.000Z", "source": "api"},
						},
						"nextCursor": map[string]any{"timestamp": 1735689600000, "id": "cur-1"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"list": []map[string]any{
						{"_id": "log-3", "chatId": "c3", "updateTime": "2025-12-31T00:00:00.000Z", "source": "api"},
					},
				},
			})

		default:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"total": 0, "list": []any{}},
			})
		}
	}))
	defer srv.Close()

	client := NewClient(
		WithBaseURL(srv.URL),
		WithAPIKey("fastgpt-personal-key-123456"),
		WithDefaultAppID("app-1"),
	)

	// 1a. All() iterator across 3 pages (0, 2, 4) + forwarded RequestOptions.
	var gotIDs []string
	for item, err := range client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{CollectionID: "col-1"},
		WithPageSize(2),
		WithPagerRequestOptions(WithRequestHeader("X-Pager-Test", "ok")),
	).All() {
		if err != nil {
			t.Fatalf("All() error = %v", err)
		}
		gotIDs = append(gotIDs, item.ID_)
	}
	if lastPagerHeader != "ok" {
		t.Fatalf("lastPagerHeader = %q, want ok", lastPagerHeader)
	}
	wantIDs := []string{"chunk-1", "chunk-2", "chunk-3", "chunk-4", "chunk-5"}
	if !slices.Equal(gotIDs, wantIDs) {
		t.Fatalf("All() IDs = %v, want %v", gotIDs, wantIDs)
	}
	if !slices.Equal(requestedOffsets, []int{0, 2, 4}) {
		t.Fatalf("requestedOffsets = %v, want [0 2 4]", requestedOffsets)
	}

	// 1b. Pages() + WithMaxItems(3).
	requestedOffsets = nil
	var pageSizes []int
	for page, err := range client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{CollectionID: "col-1"},
		WithPageSize(2),
		WithMaxItems(3),
	).Pages() {
		if err != nil {
			t.Fatalf("Pages() error = %v", err)
		}
		pageSizes = append(pageSizes, len(page))
	}
	if !slices.Equal(pageSizes, []int{2, 1}) || !slices.Equal(requestedOffsets, []int{0, 2}) {
		t.Fatalf("pageSizes=%v offsets=%v, want [2 1] / [0 2]", pageSizes, requestedOffsets)
	}

	// 1c. Next()/Current()/Err() cursor loop + WithMaxPages(2).
	requestedOffsets = nil
	pager := client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{CollectionID: "col-1"},
		WithPageSize(2),
		WithMaxPages(2),
	)
	var nextIDs []string
	for pager.Next() {
		nextIDs = append(nextIDs, pager.Current().ID_)
	}
	if err := pager.Err(); err != nil {
		t.Fatalf("pager.Err() = %v", err)
	}
	if !slices.Equal(nextIDs, []string{"chunk-1", "chunk-2", "chunk-3", "chunk-4"}) {
		t.Fatalf("Next() IDs = %v, want first 4 chunks", nextIDs)
	}

	// 1d. Pre-canceled context aborts immediately with ErrAborted.
	abortedCtx, cancel := context.WithCancelCause(t.Context())
	cancel(errors.New("stop"))
	if _, err := client.Datasets.Data.ListAutoPaging(
		abortedCtx,
		DatasetsDataListParams{CollectionID: "col-1"},
	).Collect(); !errors.Is(err, ErrAborted) {
		t.Fatalf("expected ErrAborted, got %v", err)
	}

	// 2. Cursor pagination via Apps.Logs.SearchAutoPaging + Collect().
	logs, err := client.Apps.Logs.SearchAutoPaging(t.Context(), AppsLogsSearchParams{
		DateStart: "2025-12-01T00:00:00.000Z",
		DateEnd:   "2026-01-03T00:00:00.000Z",
	}).Collect()
	if err != nil {
		t.Fatalf("SearchAutoPaging().Collect() error = %v", err)
	}
	if len(logs) != 3 || logs[0].ID_ != "log-1" || logs[2].ID_ != "log-3" {
		t.Fatalf("unexpected logs: %+v", logs)
	}

	// 3. Verify all remaining *AutoPaging facade constructors compile & work cleanly.
	for _, run := range []func() error{
		func() error {
			_, err := client.Apps.Logs.ListUsersAutoPaging(t.Context(), AppsLogsListUsersParams{DateStart: "a", DateEnd: "b"}).Collect()
			return err
		},
		func() error {
			_, err := client.Chat.Histories.ListAutoPaging(t.Context(), ChatHistoriesListParams{}).Collect()
			return err
		},
		func() error {
			_, err := client.Chat.Records.ListAutoPaging(t.Context(), ChatRecordsListParams{}).Collect()
			return err
		},
		func() error {
			_, err := client.Datasets.ListAutoPaging(t.Context(), DatasetsListParams{}).Collect()
			return err
		},
		func() error {
			_, err := client.Datasets.Collections.ListAutoPaging(t.Context(), DatasetsCollectionsListParams{DatasetID: "ds-1"}).Collect()
			return err
		},
	} {
		if err := run(); err != nil {
			t.Fatalf("AutoPaging endpoint call failed: %v", err)
		}
	}
}

func TestPageNumPaginatorClampingAndMetadata(t *testing.T) {
	// 1. Basic 1-indexed pageNum pagination.
	var pageNums []int
	basicItems, err := NewPageNumPaginator(
		t.Context(),
		1,
		2,
		func(_ context.Context, pageNum int, pageSize int) (PageSlice[string], error) {
			pageNums = append(pageNums, pageNum)
			all := []string{"a", "b", "c"}
			start := min((pageNum-1)*pageSize, len(all))
			end := min(start+pageSize, len(all))
			return PageSlice[string]{
				List:  all[start:end],
				Total: Int(len(all)),
			}, nil
		},
	).Collect()
	if err != nil {
		t.Fatalf("basic PageNum Collect() error = %v", err)
	}
	if !slices.Equal(pageNums, []int{1, 2}) || !slices.Equal(basicItems, []string{"a", "b", "c"}) {
		t.Fatalf("pageNums=%v items=%v", pageNums, basicItems)
	}

	// 2. Server clamps pageSize=100 down to 50 when starting from initialPageNum=3 (total=120).
	// Must keep sending pageSize=100 (preserving page addressing baseline) and return items 101..120 without duplicates.
	items120 := make([]int, 120)
	for i := range 120 {
		items120[i] = i + 1
	}
	type pageCall struct{ pageNum, pageSize int }
	var clampedCalls []pageCall
	tailItems, err := NewPageNumPaginator(
		t.Context(),
		3,
		100,
		func(_ context.Context, pageNum int, pageSize int) (PageSlice[int], error) {
			clampedCalls = append(clampedCalls, pageCall{pageNum, pageSize})
			clamped := min(pageSize, 50)
			start := min((pageNum-1)*clamped, len(items120))
			end := min(start+clamped, len(items120))
			return PageSlice[int]{
				List:  items120[start:end],
				Total: Int(len(items120)),
			}, nil
		},
	).Collect()
	if err != nil {
		t.Fatalf("clamped PageNum Collect() error = %v", err)
	}
	if len(tailItems) != 20 || tailItems[0] != 101 || tailItems[19] != 120 {
		t.Fatalf("tailItems = %v, want 101..120", tailItems)
	}
	if !slices.Equal(clampedCalls, []pageCall{{3, 100}, {4, 100}}) {
		t.Fatalf("clampedCalls = %+v, want [{3 100} {4 100}]", clampedCalls)
	}

	// 3. When server reports PageSize metadata, stops immediately without probing empty page 4.
	var metaCalls []pageCall
	metaItems, err := NewPageNumPaginator(
		t.Context(),
		3,
		100,
		func(_ context.Context, pageNum int, pageSize int) (PageSlice[int], error) {
			metaCalls = append(metaCalls, pageCall{pageNum, pageSize})
			clamped := min(pageSize, 50)
			start := min((pageNum-1)*clamped, len(items120))
			end := min(start+clamped, len(items120))
			return PageSlice[int]{
				List:     items120[start:end],
				Total:    Int(len(items120)),
				PageSize: clamped,
			}, nil
		},
	).Collect()
	if err != nil || len(metaItems) != 20 || len(metaCalls) != 1 {
		t.Fatalf("metaItems=%d metaCalls=%+v err=%v", len(metaItems), metaCalls, err)
	}

	// 4. Honors explicit HasMore metadata.
	var hasMoreCalls []int
	hmItems, err := NewPageNumPaginator(
		t.Context(),
		2,
		50,
		func(_ context.Context, pageNum int, _ int) (PageSlice[int], error) {
			hasMoreCalls = append(hasMoreCalls, pageNum)
			return PageSlice[int]{
				List:    []int{pageNum},
				Total:   Int(200),
				HasMore: Bool(pageNum < 3),
			}, nil
		},
	).Collect()
	if err != nil || !slices.Equal(hmItems, []int{2, 3}) || !slices.Equal(hasMoreCalls, []int{2, 3}) {
		t.Fatalf("hmItems=%v hasMoreCalls=%v err=%v", hmItems, hasMoreCalls, err)
	}

	// 5. Generic NewCursorPaginator limits (WithMaxItems, WithMaxPages).
	capped, err := NewCursorPaginator(
		t.Context(),
		nil,
		func(_ context.Context, cursor *string) (CursorPageSlice[string, string], error) {
			if cursor == nil {
				next := "cur-2"
				return CursorPageSlice[string, string]{List: []string{"a", "b"}, NextCursor: &next}, nil
			}
			next := "cur-3"
			return CursorPageSlice[string, string]{List: []string{"c", "d"}, NextCursor: &next}, nil
		},
		WithMaxItems(3),
		WithMaxPages(2),
	).Collect()
	if err != nil || !slices.Equal(capped, []string{"a", "b", "c"}) {
		t.Fatalf("capped = %v, err = %v", capped, err)
	}
}

func TestOffsetAutoPagersPreservePageNumAndOffsetPrecedence(t *testing.T) {
	allItems := make([]map[string]any, 35)
	for i := range 35 {
		allItems[i] = map[string]any{
			"_id":       "item-" + string(rune('a'+(i%26))) + string(rune('0'+(i/26))),
			"datasetId": "ds-1",
			"q":         "Q",
			"a":         "A",
		}
	}

	type capturedPageReq struct {
		path       string
		hasOffset  bool
		offset     int
		hasPageNum bool
		pageSize   int
	}
	var recorded []capturedPageReq

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		rawBytes, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(rawBytes, &body)

		rec := capturedPageReq{path: r.URL.Path}
		if offVal, ok := body["offset"].(float64); ok {
			rec.hasOffset = true
			rec.offset = int(offVal)
		}
		_, rec.hasPageNum = body["pageNum"]
		if psVal, ok := body["pageSize"].(float64); ok {
			rec.pageSize = int(psVal)
		}
		recorded = append(recorded, rec)

		if strings.HasSuffix(r.URL.Path, "/core/dataset/data/v2/list") {
			start := min(max(0, rec.offset), len(allItems))
			ps := rec.pageSize
			if ps <= 0 {
				ps = 20
			}
			end := min(start+ps, len(allItems))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"total": len(allItems),
					"list":  allItems[start:end],
				},
			})
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 200,
			"data": map[string]any{"total": 0, "list": []any{}},
		})
	}))
	defer srv.Close()

	client := NewClient(
		WithBaseURL(srv.URL),
		WithAPIKey("fastgpt-personal-key-123456"),
		WithDefaultAppID("app-1"),
	)

	// 1. PageNum=3, PageSize=10 + WithMaxItems(5) -> starts at offset=20, clamps first fetch pageSize=5, yields items[20:25].
	recorded = nil
	items, err := client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{
			CollectionID: "col-1",
			PageNum:      Int(3),
			PageSize:     Int(10),
		},
		WithMaxItems(5),
	).Collect()
	if err != nil {
		t.Fatalf("ListAutoPaging(PageNum=3, MaxItems=5) error = %v", err)
	}
	if len(recorded) != 1 || !recorded[0].hasOffset || recorded[0].offset != 20 || recorded[0].pageSize != 5 || recorded[0].hasPageNum {
		t.Fatalf("unexpected first request with PageNum=3+MaxItems=5: %+v", recorded)
	}
	if len(items) != 5 || items[0].ID_ != allItems[20]["_id"] || items[4].ID_ != allItems[24]["_id"] {
		t.Fatalf("returned wrong page slice: got len=%d first=%q want=%q", len(items), items[0].ID_, allItems[20]["_id"])
	}

	// 2. PageNum=3 + WithPageSize(10) -> starts at offset=20 and continues cleanly through item 34.
	recorded = nil
	page3Onward, err := client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{
			CollectionID: "col-1",
			PageNum:      Int(3),
		},
		WithPageSize(10),
	).Collect()
	if err != nil {
		t.Fatalf("ListAutoPaging(PageNum=3, WithPageSize(10)) error = %v", err)
	}
	if len(recorded) != 2 || recorded[0].offset != 20 || recorded[1].offset != 30 {
		t.Fatalf("unexpected offsets with WithPageSize(10): %+v", recorded)
	}
	if len(page3Onward) != 15 || page3Onward[0].ID_ != allItems[20]["_id"] || page3Onward[14].ID_ != allItems[34]["_id"] {
		t.Fatalf("unexpected tail items count=%d", len(page3Onward))
	}

	// 3. Explicit Offset=0 takes precedence over PageNum=3 (matches server normalizePagination).
	recorded = nil
	_, err = client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{
			CollectionID: "col-1",
			Offset:       Int(0),
			PageNum:      Int(3),
			PageSize:     Int(10),
		},
		WithMaxItems(2),
	).Collect()
	if err != nil || len(recorded) != 1 || recorded[0].offset != 0 {
		t.Fatalf("explicit Offset=0 must take precedence over PageNum=3: %+v, err=%v", recorded, err)
	}

	// 4. Explicit Offset=15 takes precedence over PageNum=3.
	recorded = nil
	_, err = client.Datasets.Data.ListAutoPaging(
		t.Context(),
		DatasetsDataListParams{
			CollectionID: "col-1",
			Offset:       Int(15),
			PageNum:      Int(3),
			PageSize:     Int(10),
		},
		WithMaxItems(2),
	).Collect()
	if err != nil || len(recorded) != 1 || recorded[0].offset != 15 {
		t.Fatalf("explicit Offset=15 must take precedence over PageNum=3: %+v, err=%v", recorded, err)
	}

	// 5. All 6 offset auto-paging facades honor PageNum=3, PageSize=10 -> initial offset=20.
	recorded = nil
	for _, call := range []struct {
		name string
		fn   func() error
	}{
		{"Apps.Logs.ListUsersAutoPaging", func() error {
			_, err := client.Apps.Logs.ListUsersAutoPaging(t.Context(), AppsLogsListUsersParams{DateStart: "a", DateEnd: "b", PageNum: Int(3), PageSize: Int(10)}).Collect()
			return err
		}},
		{"Chat.Histories.ListAutoPaging", func() error {
			_, err := client.Chat.Histories.ListAutoPaging(t.Context(), ChatHistoriesListParams{PageNum: Int(3), PageSize: Int(10)}).Collect()
			return err
		}},
		{"Chat.Records.ListAutoPaging", func() error {
			_, err := client.Chat.Records.ListAutoPaging(t.Context(), ChatRecordsListParams{PageNum: Int(3), PageSize: Int(10)}).Collect()
			return err
		}},
		{"Datasets.Collections.ListAutoPaging", func() error {
			_, err := client.Datasets.Collections.ListAutoPaging(t.Context(), DatasetsCollectionsListParams{DatasetID: "ds-1", PageNum: Int(3), PageSize: Int(10)}).Collect()
			return err
		}},
		{"Datasets.Data.ListAutoPaging", func() error {
			_, err := client.Datasets.Data.ListAutoPaging(t.Context(), DatasetsDataListParams{CollectionID: "col-1", PageNum: Int(3), PageSize: Int(10)}, WithMaxItems(10)).Collect()
			return err
		}},
		{"Datasets.ListAutoPaging", func() error {
			_, err := client.Datasets.ListAutoPaging(t.Context(), DatasetsListParams{PageNum: Int(3), PageSize: Int(10)}).Collect()
			return err
		}},
	} {
		if err := call.fn(); err != nil {
			t.Fatalf("%s error = %v", call.name, err)
		}
	}
	if len(recorded) != 6 {
		t.Fatalf("expected 6 requests across all offset facades, got %d", len(recorded))
	}
	for i, rec := range recorded {
		if !rec.hasOffset || rec.offset != 20 || rec.pageSize != 10 || rec.hasPageNum {
			t.Fatalf("facade #%d (%s) sent %+v, want offset=20 pageSize=10 no pageNum", i, rec.path, rec)
		}
	}
}
