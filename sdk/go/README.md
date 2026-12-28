# `github.com/fastgpt-apps/fastgpt-go`

> [!WARNING]
> **Version compatibility (`main` = upcoming `v0.2.0`)**: This `main` branch (including the mirrored `fastgpt-apps/fastgpt-go` repository homepage) tracks upcoming **`v0.2.0`**, which ships alongside **FastGPT `>= v4.19.0`** (`v0.1.0` is frozen / EOL and targets **FastGPT `v4.18.x`** only).
> The latest published Go module tag is still **`v0.1.0`** — `go get github.com/fastgpt-apps/fastgpt-go` currently installs `v0.1.0`, where `prompt.InterruptID` and `ReplyUserSelectParams.InterruptID` below do not compile; pin `@v0.1.0` and follow the [`v0.1.0` Go SDK docs](https://doc.fastgpt.io/openapi/sdk/go) on FastGPT `v4.18.x`.
> Full compatibility matrix & `0.1.0 -> 0.2.0` migration guide: [Releases & Migration](https://doc.fastgpt.io/openapi/sdk/migration) ([中文](https://doc.fastgpt.cn/openapi/sdk/migration) | AI agent Markdown: `https://doc.fastgpt.io/openapi/sdk/migration.md` / `https://doc.fastgpt.cn/openapi/sdk/migration.md`).

Official Go SDK (`package fastgpt`) for the FastGPT System OpenAPI.

- **Zero third-party dependencies** — built exclusively on the Go 1.24 standard library (`net/http`, `encoding/json`, `iter.Seq2`, `context.AfterFunc`, `log/slog`).
- **47 System OpenAPI operations** — deterministic domain service tree (`client.Apps.Logs`, `client.Chat`, `client.Datasets`, `client.Models`) generated from FastGPT's OpenAPI IR alongside `@fastgpt/sdk` (TypeScript).
- **Tri-state optional fields (`Opt[T]`)** — leverages Go 1.24 `json:",omitzero"` to distinguish omitted fields, explicit zero values (`fastgpt.Bool(false)`, `fastgpt.Int(0)`, `fastgpt.String("")`), and explicit JSON `null` (`fastgpt.Null[T]()`).
- **Streaming, interactive workflows & auto-pagination** — incremental WHATWG SSE stream (`ChatStream`), workflow human-in-the-loop recovery (`client.Chat.Interactive`), and offset/pageNum/cursor `*AutoPaging` (`*Pager[T]`).

---

## Installation

Requires **Go 1.24+**.

```bash
# FastGPT v4.18.x (current published GA tag)
go get github.com/fastgpt-apps/fastgpt-go@v0.1.0
```

> **Upgrading to FastGPT `>= v4.19.0`?** Run `go get github.com/fastgpt-apps/fastgpt-go@v0.2.0` once `v0.2.0` ships alongside `FastGPT v4.19.0` GA. See [Releases & Migration](https://doc.fastgpt.io/openapi/sdk/migration).

---

## Quick Start & Authentication

For app logs, use a personal API key with chat log access and specify the app ID in the request or client defaults. App keys can manage sessions across users in the bound app but cannot read logs.

Supports both **Personal API Keys** (full System OpenAPI access) and **App API Keys** (bound to a single app; `appId` is optional):

> [!NOTE]
> Base URL resolution order: explicit `WithBaseURL` option → `FASTGPT_BASE_URL` env var → **`https://cloud.fastgpt.cn` (official cloud)**.
> The cloud fallback is applied silently, mirroring the TypeScript SDK's `baseUrl ?? 'https://cloud.fastgpt.cn'` default.
> **Self-hosted deployments must set `WithBaseURL` or `FASTGPT_BASE_URL` explicitly** — otherwise requests and auth headers are sent to the official cloud.

```go
package main

import (
	"context"
	"fmt"
	"log"
	"os"

	fastgpt "github.com/fastgpt-apps/fastgpt-go"
)

func main() {
	ctx := context.Background()

	// Supports static keys (or FASTGPT_BASE_URL / FASTGPT_API_KEY env vars)
	// and dynamic rotation via fastgpt.WithAPIKeyProvider(...)
	client := fastgpt.NewClient(
		fastgpt.WithBaseURL(os.Getenv("FASTGPT_BASE_URL")),
		fastgpt.WithAPIKey(os.Getenv("FASTGPT_API_KEY")),
		fastgpt.WithDefaultAppID(os.Getenv("FASTGPT_APP_ID")), // optional for personal keys
	)

	catalog, err := client.Models.Catalog(ctx, fastgpt.ModelsCatalogParams{})
	if err != nil {
		log.Fatal(err)
	}
	count := 0
	if catalog.Data != nil {
		count = len(catalog.Data.Models)
	}
	fmt.Printf("version=%s models=%d\n", catalog.Version, count)
}
```

### End-User Identity Isolation (`WithIdentity`) & Per-Request Overrides

FastGPT accepts `customUid` (app keys only) or `authProxy` (proxy-enabled personal keys only) in `query` or `body` depending on the endpoint. `client.WithIdentity(...)` injects the identity automatically while sharing the underlying `*http.Client` connection pool:

```go
userClient := client.WithIdentity(fastgpt.IdentityCustomUID("customer_42"))

histories, err := userClient.Chat.Histories.List(ctx, fastgpt.ChatHistoriesListParams{
	PageSize: fastgpt.Int(20),
})

// Per-request overrides and raw HTTP response inspection
var raw fastgpt.RawResponse
detail, err := client.Datasets.Detail(
	ctx,
	fastgpt.DatasetsDetailParams{ID: "68ad85a7463006c963799a05"},
	fastgpt.WithRequestAPIKey(os.Getenv("FASTGPT_PERSONAL_KEY")),
	fastgpt.WithRequestTimeout(10*time.Second),
	fastgpt.WithRawResponse(&raw),
)
fmt.Println(detail.Name, raw.StatusCode, raw.RequestID)
```

---

## Chat Completions (Sync & SSE Streaming)

Streaming and non-streaming variants of `POST /v2/chat/completions` are exposed as `CompletionsV2` and `CompletionsV2Stream`:

```go
// Non-streaming completion
completion, err := userClient.Chat.CompletionsV2(ctx, fastgpt.ChatCompletionsV2Params{
	ChatID:   fastgpt.String("chat_001"),
	Messages: fastgpt.Some([]fastgpt.ChatMessage{fastgpt.UserMessage("Summarize today's release notes.")}),
	Detail:   fastgpt.Bool(true),
})

// Streaming SSE via Go 1.24 iter.Seq2 range loop
stream, err := userClient.Chat.CompletionsV2Stream(ctx, fastgpt.ChatCompletionsV2Params{
	ChatID:   fastgpt.String("chat_001"),
	Messages: fastgpt.Some([]fastgpt.ChatMessage{fastgpt.UserMessage("Summarize today's release notes.")}),
	Detail:   fastgpt.Bool(true),
})
if err != nil {
	log.Fatal(err)
}
defer stream.Close()

for ev, err := range stream.Events() {
	if err != nil {
		log.Fatal(err)
	}
	switch e := ev.(type) {
	case fastgpt.ChatSSEAnswerEvent:
		fmt.Print(e.TextDelta)
	case fastgpt.ChatSSEFlowNodeStatusEvent:
		fmt.Printf("\nNode: %s (%s)\n", e.Name, e.Status)
	}
}

// Safely callable both after iterating Events()/Next() or directly without iterating
summary, err := stream.FinalResult()
fmt.Printf("Title=%q Quotes=%d\n", summary.ChatTitle, len(summary.Quotes))
```

### Workflow Interactive Pause & Resume (`client.Chat.Interactive`)

> The example below targets upcoming **`v0.2.0`** (`FastGPT >= v4.19.0`). In published **`v0.1.0`** (`FastGPT v4.18.x`), `InterruptID` does not exist on `InteractivePayload` or `ReplyUser*Params`; see the [`v0.1.0` guide](https://doc.fastgpt.io/openapi/sdk/go).

```go
prompt := userClient.Chat.Interactive.ExtractInteractive(completion)
if userClient.Chat.Interactive.IsInteractivePending(prompt) {
	switch {
	case fastgpt.IsUserSelectInteractive(prompt):
		_, err = userClient.Chat.Interactive.ReplyUserSelect(ctx, fastgpt.ReplyUserSelectParams{
			ChatID:      "chat_001",
			Value:       prompt.UserSelect.UserSelectOptions[0].Value,
			InterruptID: prompt.InterruptID,
		})
	case fastgpt.IsUserInputInteractive(prompt):
		_, err = userClient.Chat.Interactive.ReplyUserForm(ctx, fastgpt.ReplyUserFormParams{
			ChatID:      "chat_001",
			Values:      map[string]any{"project": "FastGPT", "priority": "P0"},
			InterruptID: prompt.InterruptID,
		})
	}
}
```

---

## Datasets: Multipart Uploads, Unions & Auto-Pagination

```go
// Upload a local file (multipart/form-data file + JSON data)
created, err := client.Datasets.Collections.CreateByLocalFile(ctx, fastgpt.DatasetsCollectionsCreateByLocalFileParams{
	DatasetID:    "68ad85a7463006c963799a05",
	TrainingType: fastgpt.String("chunk"),
	File: fastgpt.FileUpload{
		Filename:    "handbook.md",
		ContentType: "text/markdown",
		Bytes:       markdownBytes,
	},
})

// Sealed union request helpers (e.g. DeleteCollectionByID / DeleteCollectionsByIDs / DeleteCollectionsByAPIFiles)
err = client.Datasets.Collections.Delete(ctx, fastgpt.DeleteCollectionByID(created.CollectionID))

// Offset auto-pagination (`All()`, `Pages()`, `Collect()`, or `Next()/Current()/Err()`)
for chunk, err := range client.Datasets.Data.ListAutoPaging(
	ctx,
	fastgpt.DatasetsDataListParams{CollectionID: created.CollectionID},
	fastgpt.WithPageSize(50),
	fastgpt.WithMaxItems(500),
).All() {
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(chunk.ID_, chunk.Q)
}

// Cursor auto-pagination for app logs (`POST /core/app/logs/search`)
logs, err := client.Apps.Logs.SearchAutoPaging(
	ctx,
	fastgpt.AppsLogsSearchParams{
		DateStart: "2026-01-01T00:00:00.000Z",
		DateEnd:   "2026-01-31T23:59:59.999Z",
	},
	fastgpt.WithMaxPages(5),
).Collect()
```

---

## Observability & Structured Errors

All SDK errors implement `*fastgpt.APIError` with secret-redacted messages, URLs, causes, hooks, and `slog` output:

```go
client := fastgpt.NewClient(
	fastgpt.WithAPIKey(os.Getenv("FASTGPT_API_KEY")),
	fastgpt.WithLogger(slog.Default()),
	fastgpt.WithHooks(fastgpt.Hooks{
		OnRequest: func(_ context.Context, r fastgpt.RequestHookContext) {
			log.Printf("-> %s %s (attempt %d)", r.Method, r.URL, r.Attempt)
		},
		OnResponse: func(_ context.Context, r fastgpt.ResponseHookContext) {
			log.Printf("<- %d reqId=%s (%s)", r.StatusCode, r.RequestID, r.Duration)
		},
		OnError: func(_ context.Context, e fastgpt.ErrorHookContext) {
			log.Printf("!! %s: %v", e.OperationID, e.Error)
		},
	}),
)

if _, err := client.Chat.Histories.List(ctx, fastgpt.ChatHistoriesListParams{}); err != nil {
	switch {
	case errors.Is(err, fastgpt.ErrAuth):
		// 401 / 403 / serverCode 514 (unAuthApiKey)
	case errors.Is(err, fastgpt.ErrConflict):
		// 409 / chatIsGenerating; check apiErr.ChatGeneratingConflict() for recovery fields
	case errors.Is(err, fastgpt.ErrRateLimit):
		// 429 / tooManyRequest
	case errors.Is(err, fastgpt.ErrNetwork):
		// Transport failure or truncated SSE stream before [DONE]
	case errors.Is(err, fastgpt.ErrAborted):
		// Caller context cancellation
	}
}
```

---

## Testing

Run unit tests (with race detector):

```bash
go test -count=1 -race -v ./...
```

Run live backend smoke tests (opt-in; skipped unless `FASTGPT_SMOKE_BASE_URL` and `FASTGPT_SMOKE_API_KEY` are set):

```bash
FASTGPT_SMOKE_BASE_URL=http://localhost:3000 \
FASTGPT_SMOKE_API_KEY=fastgpt-xxxx \
FASTGPT_SMOKE_APP_ID=68ad85a7463006c963799a05 \
go test -count=1 -v -run TestLive ./...
```
