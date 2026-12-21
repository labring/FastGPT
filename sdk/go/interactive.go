package fastgpt

import (
	"context"
	"encoding/json"
	"maps"
	"strings"
)

// InteractiveType identifies a flat workflow human-in-the-loop pause payload variant.
type InteractiveType string

const (
	InteractiveTypeUserSelect             InteractiveType = "userSelect"
	InteractiveTypeUserInput              InteractiveType = "userInput"
	InteractiveTypePaymentPause           InteractiveType = "paymentPause"
	InteractiveTypeAgentAsk               InteractiveType = "agentAsk"
	InteractiveTypeWorkflowBuilderPreview InteractiveType = "workflowBuilderPreview"
	InteractiveTypeUnknown                InteractiveType = "unknown"
)

// InteractiveCardStatus represents the lifecycle status of a workflow interactive card.
type InteractiveCardStatus string

const (
	InteractiveCardStatusPending   InteractiveCardStatus = "pending"
	InteractiveCardStatusSubmitted InteractiveCardStatus = "submitted"
	InteractiveCardStatusExpired   InteractiveCardStatus = "expired"
)

// UserSelectInteractiveOption describes a single selectable choice in a userSelect prompt.
type UserSelectInteractiveOption struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// UserSelectInteractiveParams holds validated parameters for a userSelect pause.
type UserSelectInteractiveParams struct {
	Description       string                        `json:"description,omitempty"`
	UserSelectOptions []UserSelectInteractiveOption `json:"userSelectOptions"`
	UserSelectedVal   string                        `json:"userSelectedVal,omitempty"`
}

// UserInputInteractiveParams holds validated parameters for a userInput form pause.
type UserInputInteractiveParams struct {
	Description string           `json:"description,omitempty"`
	InputForm   []map[string]any `json:"inputForm"`
	// Deprecated: Read-only compatibility field derived when status != "pending"; migrate to top-level Status.
	Submitted *bool `json:"submitted,omitempty"`
}

// PaymentPauseInteractiveParams holds validated parameters for a paymentPause node.
type PaymentPauseInteractiveParams struct {
	Description string `json:"description,omitempty"`
}

// InteractiveToolParams holds validated tool call parameters for agentAsk and workflowBuilderPreview pauses.
type InteractiveToolParams struct {
	ToolCallID string `json:"toolCallId"`
	Arguments  string `json:"arguments"`
}

// InteractivePayload represents a normalized flat FastGPT workflow interactive card payload.
// Known variants populate UserSelect, UserInput, PaymentPause, AgentAsk, or WorkflowBuilderPreview;
// unrecognized or malformed payloads degrade cleanly to Type == InteractiveTypeUnknown with RawType, Params, and Raw preserved.
type InteractivePayload struct {
	Type                   InteractiveType                `json:"type"`
	RawType                string                         `json:"rawType,omitempty"`
	InterruptID            string                         `json:"interruptId,omitempty"`
	Status                 InteractiveCardStatus          `json:"status,omitempty"`
	UserSelect             *UserSelectInteractiveParams   `json:"-"`
	UserInput              *UserInputInteractiveParams    `json:"-"`
	PaymentPause           *PaymentPauseInteractiveParams `json:"-"`
	AgentAsk               *InteractiveToolParams         `json:"-"`
	WorkflowBuilderPreview *InteractiveToolParams         `json:"-"`
	// Params holds the raw parameter map; for known variants prefer the typed fields above.
	Params map[string]any `json:"params,omitempty"`
	Raw    map[string]any `json:"raw,omitempty"`
}

// InteractiveUserMessage aliases ChatUserMessage for workflow recovery replies.
type InteractiveUserMessage = ChatUserMessage

// ReplyUserSelectParams holds parameters for resuming a userSelect workflow pause.
type ReplyUserSelectParams struct {
	AppID               Opt[string]
	ChatID              string
	Value               string
	InterruptID         string
	Metadata            Opt[map[string]any]
	Variables           Opt[map[string]any]
	ResponseChatItemID  Opt[string]
	Detail              Opt[bool]
	RetainDatasetCite   Opt[bool]
	ShowSkillReferences Opt[bool]
	CustomUID           Opt[string]
	AuthProxy           Opt[AuthProxy]
}

// ReplyUserFormParams holds parameters for resuming a userInput form workflow pause.
type ReplyUserFormParams struct {
	AppID               Opt[string]
	ChatID              string
	Values              map[string]any
	InterruptID         string
	Metadata            Opt[map[string]any]
	Variables           Opt[map[string]any]
	ResponseChatItemID  Opt[string]
	Detail              Opt[bool]
	RetainDatasetCite   Opt[bool]
	ShowSkillReferences Opt[bool]
	CustomUID           Opt[string]
	AuthProxy           Opt[AuthProxy]
}

// UnmarshalJSON parses and normalizes a raw JSON interactive payload.
func (p *InteractivePayload) UnmarshalJSON(data []byte) error {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if parsed := parseInteractivePayload(raw); parsed != nil {
		*p = *parsed
	} else {
		*p = InteractivePayload{}
	}
	return nil
}

// MarshalJSON serializes the interactive payload back into FastGPT's wire JSON shape.
func (p InteractivePayload) MarshalJSON() ([]byte, error) {
	if p.Type == InteractiveTypeUnknown && len(p.Raw) > 0 {
		return json.Marshal(p.Raw)
	}
	wire := map[string]any{"type": p.Type}
	if p.InterruptID != "" {
		wire["interruptId"] = p.InterruptID
	}
	if p.Status != "" {
		wire["status"] = p.Status
	}
	if params := p.wireParams(); params != nil {
		wire["params"] = params
	}
	return json.Marshal(wire)
}

func (p InteractivePayload) wireParams() any {
	switch p.Type {
	case InteractiveTypeUserSelect:
		if p.UserSelect != nil {
			return p.UserSelect
		}
	case InteractiveTypeUserInput:
		if p.UserInput != nil {
			return p.UserInput
		}
	case InteractiveTypePaymentPause:
		if p.PaymentPause != nil {
			return p.PaymentPause
		}
	case InteractiveTypeAgentAsk:
		if p.AgentAsk != nil {
			return p.AgentAsk
		}
	case InteractiveTypeWorkflowBuilderPreview:
		if p.WorkflowBuilderPreview != nil {
			return p.WorkflowBuilderPreview
		}
	default:
		if p.Params != nil {
			return p.Params
		}
	}
	return nil
}

func toStringAnyMap(val any) (map[string]any, bool) {
	m, ok := val.(map[string]any)
	return m, ok && m != nil
}

func parseUserSelectOptions(raw any) ([]UserSelectInteractiveOption, bool) {
	slice, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]UserSelectInteractiveOption, 0, len(slice))
	for _, item := range slice {
		m, ok := toStringAnyMap(item)
		if !ok {
			return nil, false
		}
		key, keyOK := m["key"].(string)
		val, valOK := m["value"].(string)
		if !keyOK || !valOK {
			return nil, false
		}
		out = append(out, UserSelectInteractiveOption{Key: key, Value: val})
	}
	return out, true
}

func parseInputFormList(raw any) ([]map[string]any, bool) {
	slice, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]map[string]any, 0, len(slice))
	for _, item := range slice {
		m, ok := toStringAnyMap(item)
		if !ok {
			return nil, false
		}
		out = append(out, maps.Clone(m))
	}
	return out, true
}

func parseInteractiveToolParams(raw map[string]any) (*InteractiveToolParams, bool) {
	toolCallID, idOK := raw["toolCallId"].(string)
	arguments, argsOK := raw["arguments"].(string)
	if !idOK || toolCallID == "" || !argsOK {
		return nil, false
	}
	return &InteractiveToolParams{ToolCallID: toolCallID, Arguments: arguments}, true
}

func parseInteractivePayload(val any) *InteractivePayload {
	switch existing := val.(type) {
	case *InteractivePayload:
		if existing == nil || existing.Type == "" {
			return nil
		}
		return existing
	case InteractivePayload:
		if existing.Type == "" {
			return nil
		}
		return &existing
	}

	m, ok := toStringAnyMap(val)
	if !ok {
		return nil
	}
	rawType, _ := m["type"].(string)
	typeName := strings.TrimSpace(rawType)
	if typeName == "" {
		return nil
	}

	rawID, _ := m["interruptId"].(string)
	interruptID := strings.TrimSpace(rawID)
	rawStatus, _ := m["status"].(string)
	status := InteractiveCardStatus(strings.TrimSpace(rawStatus))
	rawParams, hasParams := toStringAnyMap(m["params"])
	clonedParams := maps.Clone(rawParams)

	knownType := InteractiveType(typeName)
	switch knownType {
	case InteractiveTypeUserSelect:
		if hasParams {
			if options, valid := parseUserSelectOptions(rawParams["userSelectOptions"]); valid {
				desc, _ := rawParams["description"].(string)
				selected, _ := rawParams["userSelectedVal"].(string)
				return &InteractivePayload{
					Type: knownType, InterruptID: interruptID, Status: status, Params: clonedParams,
					UserSelect: &UserSelectInteractiveParams{Description: desc, UserSelectOptions: options, UserSelectedVal: selected},
				}
			}
		}
	case InteractiveTypeUserInput:
		if hasParams {
			if form, valid := parseInputFormList(rawParams["inputForm"]); valid {
				desc, _ := rawParams["description"].(string)
				var submitted *bool
				if s, ok := rawParams["submitted"].(bool); ok {
					submitted = &s
				}
				return &InteractivePayload{
					Type: knownType, InterruptID: interruptID, Status: status, Params: clonedParams,
					UserInput: &UserInputInteractiveParams{Description: desc, InputForm: form, Submitted: submitted},
				}
			}
		}
	case InteractiveTypePaymentPause:
		if hasParams {
			desc, _ := rawParams["description"].(string)
			return &InteractivePayload{
				Type: knownType, InterruptID: interruptID, Status: status, Params: clonedParams,
				PaymentPause: &PaymentPauseInteractiveParams{Description: desc},
			}
		}
	case InteractiveTypeAgentAsk, InteractiveTypeWorkflowBuilderPreview:
		if hasParams {
			if toolParams, valid := parseInteractiveToolParams(rawParams); valid {
				p := &InteractivePayload{Type: knownType, InterruptID: interruptID, Status: status, Params: clonedParams}
				if knownType == InteractiveTypeAgentAsk {
					p.AgentAsk = toolParams
				} else {
					p.WorkflowBuilderPreview = toolParams
				}
				return p
			}
		}
	default:
		// Non-known objects without a params object or non-empty interruptId are not interactive cards.
		if !hasParams && interruptID == "" {
			return nil
		}
	}

	return &InteractivePayload{
		Type: InteractiveTypeUnknown, RawType: typeName, InterruptID: interruptID, Status: status,
		Params: clonedParams, Raw: maps.Clone(m),
	}
}

// IsUserSelectInteractive reports whether payload is a validated userSelect prompt.
func IsUserSelectInteractive(payload *InteractivePayload) bool {
	return payload != nil && payload.Type == InteractiveTypeUserSelect && payload.UserSelect != nil
}

// IsUserInputInteractive reports whether payload is a validated userInput form prompt.
func IsUserInputInteractive(payload *InteractivePayload) bool {
	return payload != nil && payload.Type == InteractiveTypeUserInput && payload.UserInput != nil
}

// IsPaymentPauseInteractive reports whether payload is a paymentPause prompt.
func IsPaymentPauseInteractive(payload *InteractivePayload) bool {
	return payload != nil && payload.Type == InteractiveTypePaymentPause && payload.PaymentPause != nil
}

// IsAgentAskInteractive reports whether payload is a validated agentAsk tool prompt.
func IsAgentAskInteractive(payload *InteractivePayload) bool {
	return payload != nil && payload.Type == InteractiveTypeAgentAsk && payload.AgentAsk != nil
}

// IsWorkflowBuilderPreviewInteractive reports whether payload is a validated workflowBuilderPreview prompt.
func IsWorkflowBuilderPreviewInteractive(payload *InteractivePayload) bool {
	return payload != nil && payload.Type == InteractiveTypeWorkflowBuilderPreview && payload.WorkflowBuilderPreview != nil
}

func resolveOrParseInteractive(p *InteractivePayload, raw any) *InteractivePayload {
	if p != nil {
		return p
	}
	return parseInteractivePayload(raw)
}

func isInteractivePayloadPending(p *InteractivePayload) bool {
	return p != nil && (p.Status == "" || p.Status == InteractiveCardStatusPending)
}

func extractInteractiveFromCompletion(res ChatCompletionsV2Res) *InteractivePayload {
	if len(res.Choices) == 0 {
		return nil
	}
	parts, ok := res.Choices[0].Message.Content.Parts()
	if !ok {
		return nil
	}
	var firstPending, firstCard *InteractivePayload
	for _, item := range parts {
		if parsed := parseInteractivePayload(item["interactive"]); parsed != nil {
			if isInteractivePayloadPending(parsed) {
				if parsed.Type == InteractiveTypePaymentPause {
					return parsed
				}
				if firstPending == nil {
					firstPending = parsed
				}
			}
			if firstCard == nil {
				firstCard = parsed
			}
		}
	}
	if firstPending != nil {
		return firstPending
	}
	return firstCard
}

func extractInteractiveFromJSON(data []byte) *InteractivePayload {
	var decoded any
	if err := json.Unmarshal(data, &decoded); err != nil {
		return nil
	}
	return extractInteractiveFromAny(decoded)
}

// ExtractInteractive inspects a ChatStreamFinalResult, ChatCompletionsV2Res, InteractivePayload,
// or raw JSON/map response and returns any flat interactive payload, or nil if none is present.
func ExtractInteractive(result any) *InteractivePayload {
	if result == nil {
		return nil
	}
	switch v := result.(type) {
	case *InteractivePayload, InteractivePayload:
		return parseInteractivePayload(v)
	case *ChatCompletionsV2Res:
		if v == nil {
			return nil
		}
		return extractInteractiveFromCompletion(*v)
	case ChatCompletionsV2Res:
		return extractInteractiveFromCompletion(v)
	case *ChatStreamFinalResult:
		if v == nil {
			return nil
		}
		return resolveOrParseInteractive(v.Interactive, v.RawInteractive)
	case ChatStreamFinalResult:
		return resolveOrParseInteractive(v.Interactive, v.RawInteractive)
	case *ChatSSEInteractiveEvent:
		if v == nil {
			return nil
		}
		return resolveOrParseInteractive(v.Interactive, v.Value)
	case ChatSSEInteractiveEvent:
		return resolveOrParseInteractive(v.Interactive, v.Value)
	case ChatSSEEvent:
		return nil
	case json.RawMessage:
		return extractInteractiveFromJSON(v)
	case []byte:
		return extractInteractiveFromJSON(v)
	case map[string]any:
		return extractInteractiveFromAny(v)
	}
	rawBytes, err := json.Marshal(result)
	if err != nil {
		return nil
	}
	return extractInteractiveFromJSON(rawBytes)
}

func extractInteractiveFromAny(val any) *InteractivePayload {
	m, ok := toStringAnyMap(val)
	if !ok {
		return nil
	}
	if top := parseInteractivePayload(m["interactive"]); top != nil {
		return top
	}
	if direct := parseInteractivePayload(m); direct != nil {
		return direct
	}
	choices, ok := m["choices"].([]any)
	if !ok || len(choices) == 0 {
		return nil
	}
	firstChoice, ok := toStringAnyMap(choices[0])
	if !ok {
		return nil
	}
	message, ok := toStringAnyMap(firstChoice["message"])
	if !ok {
		return nil
	}
	content, ok := message["content"].([]any)
	if !ok {
		return nil
	}
	var firstPending, firstCard *InteractivePayload
	for _, item := range content {
		if itemMap, ok := toStringAnyMap(item); ok {
			if parsed := parseInteractivePayload(itemMap["interactive"]); parsed != nil {
				if isInteractivePayloadPending(parsed) {
					if parsed.Type == InteractiveTypePaymentPause {
						return parsed
					}
					if firstPending == nil {
						firstPending = parsed
					}
				}
				if firstCard == nil {
					firstCard = parsed
				}
			}
		}
	}
	if firstPending != nil {
		return firstPending
	}
	return firstCard
}

// IsInteractivePending reports whether a completion, stream final result, or interactive card
// is waiting for user input (omitted Status or Status == "pending" is pending; all other statuses fail closed).
func IsInteractivePending(result any) bool {
	return isInteractivePayloadPending(ExtractInteractive(result))
}

// BuildUserSelectMessage constructs a user recovery message matching FastGPT's dispatchUserSelect protocol.
func BuildUserSelectMessage(selectedValue string) InteractiveUserMessage {
	return UserMessage(selectedValue)
}

// BuildUserFormMessage constructs a user recovery message matching FastGPT's dispatchFormInput protocol.
func BuildUserFormMessage(values map[string]any) (InteractiveUserMessage, error) {
	if values == nil {
		values = map[string]any{}
	}
	encoded, err := json.Marshal(values)
	if err != nil {
		return InteractiveUserMessage{}, err
	}
	return UserMessage(string(encoded)), nil
}

// InteractiveService exposes workflow interactive pause detection and resumption helpers
// mounted on Client.Chat.Interactive.
type InteractiveService struct {
	chat *ChatResource
}

func newInteractiveService(chat *ChatResource) *InteractiveService {
	return &InteractiveService{chat: chat}
}

func (s *InteractiveService) IsInteractivePending(result any) bool {
	return IsInteractivePending(result)
}

func (s *InteractiveService) ExtractInteractive(result any) *InteractivePayload {
	return ExtractInteractive(result)
}

func (s *InteractiveService) BuildUserSelectMessage(selectedValue string) InteractiveUserMessage {
	return BuildUserSelectMessage(selectedValue)
}

func (s *InteractiveService) BuildUserFormMessage(values map[string]any) (InteractiveUserMessage, error) {
	return BuildUserFormMessage(values)
}

func optionalInterruptID(id string) Opt[string] {
	if trimmed := strings.TrimSpace(id); trimmed != "" {
		return String(trimmed)
	}
	return Opt[string]{}
}

func buildUserSelectCompletionsParams(params ReplyUserSelectParams) ChatCompletionsV2Params {
	return ChatCompletionsV2Params{
		AppID: params.AppID, ChatID: String(params.ChatID), Metadata: params.Metadata,
		Messages: Some([]ChatMessage{BuildUserSelectMessage(params.Value)}), Variables: params.Variables,
		ResponseChatItemID: params.ResponseChatItemID, Detail: params.Detail,
		RetainDatasetCite: params.RetainDatasetCite, ShowSkillReferences: params.ShowSkillReferences,
		InterruptID: optionalInterruptID(params.InterruptID), CustomUID: params.CustomUID, AuthProxy: params.AuthProxy,
	}
}

func buildUserFormCompletionsParams(params ReplyUserFormParams) (ChatCompletionsV2Params, error) {
	msg, err := BuildUserFormMessage(params.Values)
	if err != nil {
		return ChatCompletionsV2Params{}, newBadRequestError("Failed to encode interactive form values", "", err, nil)
	}
	return ChatCompletionsV2Params{
		AppID: params.AppID, ChatID: String(params.ChatID), Metadata: params.Metadata,
		Messages: Some([]ChatMessage{msg}), Variables: params.Variables,
		ResponseChatItemID: params.ResponseChatItemID, Detail: params.Detail,
		RetainDatasetCite: params.RetainDatasetCite, ShowSkillReferences: params.ShowSkillReferences,
		InterruptID: optionalInterruptID(params.InterruptID), CustomUID: params.CustomUID, AuthProxy: params.AuthProxy,
	}, nil
}

// ReplyUserSelect submits a userSelect choice and resumes workflow execution in non-streaming mode.
func (s *InteractiveService) ReplyUserSelect(ctx context.Context, params ReplyUserSelectParams, opts ...RequestOption) (*ChatCompletionsV2Res, error) {
	return s.chat.CompletionsV2(ctx, buildUserSelectCompletionsParams(params), opts...)
}

// ReplyUserSelectStream submits a userSelect choice and resumes workflow execution as an SSE stream.
func (s *InteractiveService) ReplyUserSelectStream(ctx context.Context, params ReplyUserSelectParams, opts ...RequestOption) (*ChatStream, error) {
	return s.chat.CompletionsV2Stream(ctx, buildUserSelectCompletionsParams(params), opts...)
}

// ReplyUserForm submits userInput form values and resumes workflow execution in non-streaming mode.
func (s *InteractiveService) ReplyUserForm(ctx context.Context, params ReplyUserFormParams, opts ...RequestOption) (*ChatCompletionsV2Res, error) {
	reqParams, err := buildUserFormCompletionsParams(params)
	if err != nil {
		return nil, err
	}
	return s.chat.CompletionsV2(ctx, reqParams, opts...)
}

// ReplyUserFormStream submits userInput form values and resumes workflow execution as an SSE stream.
func (s *InteractiveService) ReplyUserFormStream(ctx context.Context, params ReplyUserFormParams, opts ...RequestOption) (*ChatStream, error) {
	reqParams, err := buildUserFormCompletionsParams(params)
	if err != nil {
		return nil, err
	}
	return s.chat.CompletionsV2Stream(ctx, reqParams, opts...)
}
