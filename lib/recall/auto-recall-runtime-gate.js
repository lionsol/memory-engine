function normalize(v) {
  return String(v || "").trim().toLowerCase();
}

function normalizeExact(v) {
  return String(v || "").trim();
}

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] != null) return obj[k];
  }
  return undefined;
}

function normalizeAllowlist(value, fallback) {
  const values = Array.isArray(value) ? value : fallback;
  return values.map(normalize);
}

function normalizeExactAllowlist(value, fallback) {
  const values = Array.isArray(value) ? value : fallback;
  return values.map(normalizeExact);
}

function pickOptional(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) {
      return { present: true, value: normalize(obj[key]) };
    }
  }
  return { present: false, value: null };
}

import { ownerDirect } from "./disclosure/owner-trust.js";

export function evaluateAutoRecallRuntimeGate({ event, ctx, config = {} }) {
  if (config.disclosurePolicyMode === "owner_trust") {
    if (!ownerDirect(event, ctx) || config.cardFirstRuntime?.enabled !== true)
      return { allowed: false, reason: "owner_direct_required" };
    event = { ...event, chat_type: "interactive_user_chat", message_role: "user" };
  }
  const agentId = normalize(
    pick(event, ["agent_id", "agentId", "agent", "agentName"]) ||
    pick(ctx, ["agent_id", "agentId", "agent", "agentName"])
  );

  const trigger = normalize(
    pick(ctx, ["trigger"]) ?? pick(event, ["trigger"])
  );
  const sessionId = normalizeExact(
    pick(event, ["session_id", "sessionId", "sessionKey"]) ||
    pick(ctx, ["session_id", "sessionId", "sessionKey"])
  );
  const chatType = pickOptional(
    event,
    ["chat_type", "chatType", "chat"]
  );
  const contextChatType = chatType.present
    ? chatType
    : pickOptional(ctx, ["chat_type", "chatType", "chat"]);
  const messageRole = pickOptional(
    event,
    ["message_role", "messageRole", "role"]
  );
  const contextMessageRole = messageRole.present
    ? messageRole
    : pickOptional(ctx, ["message_role", "messageRole", "role"]);

  const allowAgents = normalizeAllowlist(
    config.agentAllowlist ?? config.agent_allowlist,
    ["edi"],
  );
  const allowSessions = normalizeExactAllowlist(
    config.sessionAllowlist ?? config.session_allowlist,
    [],
  );
  const allowTriggers = normalizeAllowlist(
    config.triggerAllowlist ?? config.trigger_allowlist,
    ["user"],
  );
  const allowChatTypes = normalizeAllowlist(
    config.chatTypeAllowlist ?? config.chat_type_allowlist,
    ["interactive_user_chat"],
  );
  const allowRoles = normalizeAllowlist(
    config.messageRoleAllowlist ?? config.message_role_allowlist,
    ["user"],
  );

  if (!agentId) {
    return { allowed: false, reason: "denied_missing_agent_id" };
  }

  if (!allowAgents.includes(agentId)) {
    return { allowed: false, reason: "denied_by_agent_allowlist", agentId };
  }

  if (allowSessions.length > 0 && !sessionId) {
    return { allowed: false, reason: "denied_missing_session_id", agentId };
  }

  if (allowSessions.length > 0 && !allowSessions.includes(sessionId)) {
    return {
      allowed: false,
      reason: "denied_by_session_allowlist",
      agentId,
      sessionId,
    };
  }

  if (!trigger) {
    return { allowed: false, reason: "denied_missing_trigger", agentId };
  }

  if (!allowTriggers.includes(trigger)) {
    return { allowed: false, reason: "denied_by_trigger_allowlist", agentId, trigger };
  }

  if (contextChatType.present && allowChatTypes.length && !allowChatTypes.includes(contextChatType.value)) {
    return {
      allowed: false,
      reason: "denied_by_chat_type_allowlist",
      agentId,
      trigger,
      chatType: contextChatType.value,
    };
  }

  if (contextMessageRole.present && allowRoles.length && !allowRoles.includes(contextMessageRole.value)) {
    return {
      allowed: false,
      reason: "denied_by_message_role_allowlist",
      agentId,
      trigger,
      messageRole: contextMessageRole.value,
    };
  }

  return {
    allowed: true,
    agentId,
    ...(allowSessions.length > 0 ? { sessionId } : {}),
    trigger,
    chatType: contextChatType.value,
    messageRole: contextMessageRole.value,
  };
}
