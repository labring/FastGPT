package cn.fastgpt.sdk.sse;

import cn.fastgpt.sdk.errors.FastGPTException;
import cn.fastgpt.sdk.interactive.InteractivePayload;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Sealed hierarchy representing all typed Server-Sent Events emitted by FastGPT streaming chat endpoints.
 */
public sealed interface ChatSseEvent
    permits ChatSseEvent.Answer,
        ChatSseEvent.FlowNodeStatus,
        ChatSseEvent.FlowNodeResponse,
        ChatSseEvent.FlowResponses,
        ChatSseEvent.Interactive,
        ChatSseEvent.ToolCall,
        ChatSseEvent.ToolParams,
        ChatSseEvent.ToolResponse,
        ChatSseEvent.ChatTitle,
        ChatSseEvent.WorkflowDuration,
        ChatSseEvent.UpdateVariables,
        ChatSseEvent.Plan,
        ChatSseEvent.PlanStatus,
        ChatSseEvent.SandboxStatus,
        ChatSseEvent.SkillCall,
        ChatSseEvent.ResumePhase,
        ChatSseEvent.ResumeCompleted,
        ChatSseEvent.ResumeUnavailable,
        ChatSseEvent.ErrorEvent,
        ChatSseEvent.Unknown {

  enum Type {
    ANSWER("answer"),
    FLOW_NODE_STATUS("flowNodeStatus"),
    FLOW_NODE_RESPONSE("flowNodeResponse"),
    FLOW_RESPONSES("flowResponses"),
    INTERACTIVE("interactive"),
    TOOL_CALL("toolCall"),
    TOOL_PARAMS("toolParams"),
    TOOL_RESPONSE("toolResponse"),
    CHAT_TITLE("chatTitle"),
    WORKFLOW_DURATION("workflowDuration"),
    UPDATE_VARIABLES("updateVariables"),
    PLAN("plan"),
    PLAN_STATUS("planStatus"),
    SANDBOX_STATUS("sandboxStatus"),
    SKILL_CALL("skillCall"),
    RESUME_PHASE("resumePhase"),
    RESUME_COMPLETED("resumeCompleted"),
    RESUME_UNAVAILABLE("resumeUnavailable"),
    ERROR("error"),
    UNKNOWN("unknown");

    private final String wireName;

    Type(String wireName) {
      this.wireName = wireName;
    }

    public String wireName() {
      return wireName;
    }
  }

  Type type();

  record Answer(String textDelta, String reasoningDelta, boolean fast, JsonNode raw)
      implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.ANSWER;
    }
  }

  record FlowNodeStatus(String status, String name, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.FLOW_NODE_STATUS;
    }
  }

  record FlowNodeResponse(Map<String, Object> data, JsonNode raw) implements ChatSseEvent {
    public FlowNodeResponse {
      data =
          data == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(data));
    }

    @Override
    public Type type() {
      return Type.FLOW_NODE_RESPONSE;
    }
  }

  record FlowResponses(List<Map<String, Object>> data, JsonNode raw) implements ChatSseEvent {
    public FlowResponses {
      data = data == null ? List.of() : Collections.unmodifiableList(new ArrayList<>(data));
    }

    @Override
    public Type type() {
      return Type.FLOW_RESPONSES;
    }
  }

  record Interactive(InteractivePayload interactive, JsonNode value, JsonNode raw)
      implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.INTERACTIVE;
    }
  }

  record ToolCall(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.TOOL_CALL;
    }
  }

  record ToolParams(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.TOOL_PARAMS;
    }
  }

  record ToolResponse(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.TOOL_RESPONSE;
    }
  }

  record ChatTitle(String title, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.CHAT_TITLE;
    }
  }

  record WorkflowDuration(double durationSeconds, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.WORKFLOW_DURATION;
    }
  }

  record UpdateVariables(Map<String, Object> variables, JsonNode raw) implements ChatSseEvent {
    public UpdateVariables {
      variables =
          variables == null
              ? Map.of()
              : Collections.unmodifiableMap(new LinkedHashMap<>(variables));
    }

    @Override
    public Type type() {
      return Type.UPDATE_VARIABLES;
    }
  }

  record Plan(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.PLAN;
    }
  }

  record PlanStatus(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.PLAN_STATUS;
    }
  }

  record SandboxStatus(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.SANDBOX_STATUS;
    }
  }

  record SkillCall(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.SKILL_CALL;
    }
  }

  record ResumePhase(String phase, String raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.RESUME_PHASE;
    }
  }

  record ResumeCompleted(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.RESUME_COMPLETED;
    }
  }

  record ResumeUnavailable(JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.RESUME_UNAVAILABLE;
    }
  }

  record ErrorEvent(FastGPTException error, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.ERROR;
    }
  }

  record Unknown(String event, JsonNode data, JsonNode raw) implements ChatSseEvent {
    @Override
    public Type type() {
      return Type.UNKNOWN;
    }
  }
}
