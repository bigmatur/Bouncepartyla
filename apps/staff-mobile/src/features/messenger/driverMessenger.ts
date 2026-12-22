import { supabase } from "../../lib/supabase";

export type DriverInternalConversation = {
  id: string;
  subject: string | null;
  status: string | null;
  unread_count: number | null;
  driver_unread_count: number | null;
  last_message_at: string | null;
};

export type DriverInternalMessage = {
  id: string;
  conversation_id: string;
  direction: "inbound" | "outbound" | "internal";
  channel: string;
  body_text: string | null;
  status: string | null;
  metadata: Record<string, unknown> | null;
  sent_at: string | null;
  created_at: string;
};

function asErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return fallback;
}

function randomHexChunk(length: number) {
  let chunk = "";

  while (chunk.length < length) {
    chunk += Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
  }

  return chunk.slice(0, length);
}

function createClientMessageId() {
  const p1 = randomHexChunk(8);
  const p2 = randomHexChunk(4);
  const p3 = `4${randomHexChunk(3)}`;
  const p4 = ((8 + Math.floor(Math.random() * 4)).toString(16) + randomHexChunk(3));
  const p5 = randomHexChunk(12);

  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

export async function getDriverInternalConversation(): Promise<DriverInternalConversation | null> {
  const result = await supabase.rpc("get_my_driver_internal_conversation");

  if (result.error) {
    throw new Error(result.error.message);
  }

  const row = Array.isArray(result.data) ? result.data[0] : result.data;

  if (!row) {
    return null;
  }

  return {
    id: String(row.id),
    subject: row.subject ? String(row.subject) : null,
    status: row.status ? String(row.status) : null,
    unread_count:
      row.unread_count == null ? null : Number(row.unread_count),
    driver_unread_count:
      row.driver_unread_count == null
        ? null
        : Number(row.driver_unread_count),
    last_message_at: row.last_message_at
      ? String(row.last_message_at)
      : null,
  };
}

export async function ensureDriverInternalConversation(): Promise<string> {
  const result = await supabase.rpc("ensure_my_driver_internal_conversation");

  if (result.error) {
    throw new Error(result.error.message);
  }

  const value = result.data;

  if (!value) {
    throw new Error("Could not create the driver support chat.");
  }

  return String(value);
}

export async function getDriverInternalUnreadCount(): Promise<number> {
  const result = await supabase.rpc("get_my_driver_internal_unread_count");

  if (result.error) {
    throw new Error(result.error.message);
  }

  const value = Number(result.data ?? 0);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export async function getDriverInternalMessages(params?: {
  limit?: number;
  before?: string | null;
  beforeMessageId?: string | null;
}): Promise<DriverInternalMessage[]> {
  const limit = Math.max(1, Math.min(Number(params?.limit ?? 40), 100));

  const result = await supabase.rpc("get_my_driver_internal_messages", {
    p_limit: limit,
    p_before: params?.before || null,
    p_before_message_id: params?.beforeMessageId || null,
  });

  if (result.error) {
    throw new Error(result.error.message);
  }

  const rows = Array.isArray(result.data) ? result.data : [];

  return rows.map((row) => ({
    id: String(row.id),
    conversation_id: String(row.conversation_id),
    direction: String(row.direction || "internal") as DriverInternalMessage["direction"],
    channel: String(row.channel || "internal"),
    body_text: row.body_text == null ? null : String(row.body_text),
    status: row.status == null ? null : String(row.status),
    metadata:
      row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : null,
    sent_at: row.sent_at == null ? null : String(row.sent_at),
    created_at: String(row.created_at),
  }));
}

export async function sendDriverInternalMessage(body: string) {
  const trimmedBody = String(body || "").trim();

  if (!trimmedBody) {
    throw new Error("Message cannot be empty.");
  }

  const clientMessageId = createClientMessageId();

  const result = await supabase.rpc("send_my_driver_internal_message", {
    p_client_message_id: clientMessageId,
    p_body: trimmedBody,
  });

  if (result.error) {
    throw new Error(result.error.message);
  }

  return result.data;
}

export async function markDriverInternalConversationRead(conversationId: string) {
  const safeConversationId = String(conversationId || "").trim();

  if (!safeConversationId) {
    throw new Error("Missing conversation id.");
  }

  const result = await supabase.rpc("mark_my_driver_internal_conversation_read", {
    p_conversation_id: safeConversationId,
  });

  if (result.error) {
    throw new Error(result.error.message);
  }

  return result.data;
}

export function normalizeDriverMessengerError(error: unknown) {
  return asErrorMessage(error, "Could not update the support chat.");
}
