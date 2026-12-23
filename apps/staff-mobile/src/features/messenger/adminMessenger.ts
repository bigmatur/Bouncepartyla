import { supabase } from "../../lib/supabase";

export type AdminInternalConversation = {
  id: string;
  subject: string;
  driverName: string;
  unreadCount: number;
  lastMessageAt: string | null;
};

export type AdminInternalMessage = {
  id: string;
  conversationId: string;
  direction: "inbound" | "outbound" | "internal";
  bodyText: string | null;
  senderName: string;
  sentAt: string;
};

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
  return [
    randomHexChunk(8),
    randomHexChunk(4),
    `4${randomHexChunk(3)}`,
    `${(8 + Math.floor(Math.random() * 4)).toString(16)}${randomHexChunk(3)}`,
    randomHexChunk(12),
  ].join("-");
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return fallback;
}

export async function loadAdminInternalConversations(): Promise<AdminInternalConversation[]> {
  const result = await supabase
    .from("crm_conversations")
    .select("id, subject, unread_count, last_message_at, created_at, route_drivers(name)")
    .in("conversation_scope", ["internal", "internal_driver"])
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(50);

  if (result.error) {
    throw new Error(result.error.message);
  }

  return (result.data || []).map((row: any) => {
    const driver = Array.isArray(row.route_drivers)
      ? row.route_drivers[0]
      : row.route_drivers;

    return {
      id: String(row.id),
      subject: String(row.subject || "Internal chat"),
      driverName: String(driver?.name || "").trim(),
      unreadCount: Math.max(0, Number(row.unread_count || 0)),
      lastMessageAt: row.last_message_at ? String(row.last_message_at) : null,
    };
  });
}

export async function loadAdminInternalMessages(conversationId: string): Promise<AdminInternalMessage[]> {
  const result = await supabase
    .from("crm_messages")
    .select("id, conversation_id, direction, body_text, sender_identity, metadata, sent_at, created_at")
    .eq("conversation_id", conversationId)
    .eq("channel", "internal")
    .order("sent_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true })
    .limit(100);

  if (result.error) {
    throw new Error(result.error.message);
  }

  return (result.data || []).map((row: any) => {
    const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};

    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      direction: String(row.direction || "internal") as AdminInternalMessage["direction"],
      bodyText: row.body_text == null ? null : String(row.body_text),
      senderName: String(row.sender_identity || metadata.sender_display_name || "").trim(),
      sentAt: String(row.sent_at || row.created_at),
    };
  });
}

export async function markAdminInternalConversationRead(conversationId: string) {
  const result = await supabase.rpc("admin_mark_internal_conversation_read", {
    p_conversation_id: conversationId,
  });

  if (result.error) {
    throw new Error(result.error.message);
  }
}

export async function sendAdminInternalMessage(conversationId: string, body: string) {
  const trimmedBody = body.trim();

  if (!trimmedBody) {
    throw new Error("Message cannot be empty.");
  }

  const result = await supabase.rpc("admin_reply_internal_conversation", {
    p_conversation_id: conversationId,
    p_client_message_id: createClientMessageId(),
    p_body: trimmedBody,
    p_attachments: [],
  });

  if (result.error) {
    throw new Error(result.error.message);
  }
}

export function normalizeAdminMessengerError(error: unknown) {
  return errorMessage(error, "Could not update internal chat.");
}
