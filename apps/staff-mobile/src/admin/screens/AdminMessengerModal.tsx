import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import {
  loadAdminInternalConversations,
  loadAdminInternalMessages,
  markAdminInternalConversationRead,
  normalizeAdminMessengerError,
  sendAdminInternalMessage,
  type AdminInternalConversation,
  type AdminInternalMessage,
} from "../../features/messenger/adminMessenger";

function timeLabel(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function AdminMessengerModal({
  visible,
  canReply,
  onClose,
  onUnreadCountChange,
}: {
  visible: boolean;
  canReply: boolean;
  onClose: () => void;
  onUnreadCountChange?: (count: number) => void;
}) {
  const [conversations, setConversations] = useState<AdminInternalConversation[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [messages, setMessages] = useState<AdminInternalMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const scrollRef = useRef<ScrollView | null>(null);

  const selectedConversation = useMemo(
    () => conversations.find((conversation) => conversation.id === selectedId) || null,
    [conversations, selectedId],
  );

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setError("");

    try {
      const nextConversations = await loadAdminInternalConversations();
      const unreadCount = nextConversations.reduce(
        (sum, conversation) => sum + conversation.unreadCount,
        0,
      );
      onUnreadCountChange?.(unreadCount);
      setConversations(nextConversations);

      const nextSelectedId = nextConversations.some((row) => row.id === selectedId)
        ? selectedId
        : nextConversations.find((row) => row.unreadCount > 0)?.id || nextConversations[0]?.id || "";

      setSelectedId(nextSelectedId);

      if (!nextSelectedId) {
        setMessages([]);
        return;
      }

      const nextMessages = await loadAdminInternalMessages(nextSelectedId);
      setMessages(nextMessages);

      if (nextConversations.find((row) => row.id === nextSelectedId)?.unreadCount) {
        await markAdminInternalConversationRead(nextSelectedId);
        setConversations((current) => current.map((row) => (
          row.id === nextSelectedId ? { ...row, unreadCount: 0 } : row
        )));
        onUnreadCountChange?.(
          nextConversations.reduce(
            (sum, row) => sum + (row.id === nextSelectedId ? 0 : row.unreadCount),
            0,
          ),
        );
      }
    } catch (refreshError) {
      if (!silent) setError(normalizeAdminMessengerError(refreshError));
    }
  }, [onUnreadCountChange, selectedId]);

  useEffect(() => {
    if (!visible) return;

    setLoading(true);
    void refresh().finally(() => setLoading(false));

    const interval = setInterval(() => {
      void refresh(true);
    }, 8000);

    return () => clearInterval(interval);
  }, [refresh, visible]);

  useEffect(() => {
    if (!visible || !selectedId) return;

    void loadAdminInternalMessages(selectedId)
      .then(setMessages)
      .catch((loadError) => setError(normalizeAdminMessengerError(loadError)));
  }, [selectedId, visible]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [messages.length]);

  const send = useCallback(async () => {
    if (!selectedId || !draft.trim() || sending) return;

    setSending(true);
    setError("");
    try {
      await sendAdminInternalMessage(selectedId, draft);
      setDraft("");
      await refresh();
    } catch (sendError) {
      setError(normalizeAdminMessengerError(sendError));
    } finally {
      setSending(false);
    }
  }, [draft, refresh, selectedId, sending]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.backdrop}
      >
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View>
              <Text style={styles.eyebrow}>INTERNAL MESSENGER</Text>
              <Text style={styles.title}>{selectedConversation?.driverName || "Team chat"}</Text>
            </View>
            <Pressable onPress={onClose} style={styles.minimizeButton}>
              <Text style={styles.minimizeText}>—</Text>
            </Pressable>
          </View>

          {conversations.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.conversationTabsScroll}
              contentContainerStyle={styles.conversationTabs}
            >
              {conversations.map((conversation) => (
                <Pressable
                  key={conversation.id}
                  onPress={() => setSelectedId(conversation.id)}
                  style={[styles.conversationTab, selectedId === conversation.id ? styles.conversationTabActive : null]}
                >
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={[styles.conversationTabText, selectedId === conversation.id ? styles.conversationTabTextActive : null]}
                  >
                    {conversation.driverName || conversation.subject}
                  </Text>
                  {conversation.unreadCount > 0 ? (
                    <View style={styles.unreadBadge}><Text style={styles.unreadText}>{conversation.unreadCount}</Text></View>
                  ) : null}
                </Pressable>
              ))}
            </ScrollView>
          ) : null}

          {error ? <Text style={styles.errorText}>{error}</Text> : null}

          {loading ? (
            <View style={styles.center}><ActivityIndicator color="#23313f" /></View>
          ) : conversations.length === 0 ? (
            <View style={styles.center}>
              <Text style={styles.emptyTitle}>No internal conversations yet</Text>
              <Text style={styles.emptyText}>A driver conversation will appear here after the first message.</Text>
            </View>
          ) : (
            <ScrollView ref={scrollRef} style={styles.messages} contentContainerStyle={styles.messagesContent}>
              {messages.map((message) => {
                const mine = message.direction === "outbound";
                return (
                  <View key={message.id} style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleOther]}>
                    <Text style={[styles.bubbleSender, mine ? styles.bubbleSenderMine : null]}>
                      {mine ? message.senderName || "Staff" : message.senderName || selectedConversation?.driverName || "Driver"}
                    </Text>
                    <Text style={[styles.bubbleText, mine ? styles.bubbleTextMine : null]}>{message.bodyText || "(attachment)"}</Text>
                    <Text style={[styles.bubbleTime, mine ? styles.bubbleTimeMine : null]}>{timeLabel(message.sentAt)}</Text>
                  </View>
                );
              })}
            </ScrollView>
          )}

          {selectedId ? (
            <View style={styles.composer}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                editable={canReply && !sending}
                multiline
                maxLength={4000}
                placeholder={canReply ? "Type a message…" : "Reply permission required"}
                placeholderTextColor="#9a8d7e"
                style={styles.input}
              />
              <Pressable
                disabled={!canReply || sending || !draft.trim()}
                onPress={() => void send()}
                style={[styles.sendButton, !canReply || sending || !draft.trim() ? styles.disabled : null]}
              >
                <Text style={styles.sendText}>{sending ? "…" : "Send"}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { backgroundColor: "rgba(20,27,34,0.42)", flex: 1, justifyContent: "flex-end" },
  sheet: { backgroundColor: "#f5f1e8", borderTopLeftRadius: 24, borderTopRightRadius: 24, height: "78%", overflow: "hidden" },
  header: { alignItems: "center", borderBottomColor: "#e1d8cc", borderBottomWidth: 1, flexDirection: "row", justifyContent: "space-between", padding: 16 },
  eyebrow: { color: "#b88645", fontSize: 9, fontWeight: "900", letterSpacing: 1.2 },
  title: { color: "#23313f", fontSize: 20, fontWeight: "900", marginTop: 3 },
  minimizeButton: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 999, height: 38, justifyContent: "center", width: 38 },
  minimizeText: { color: "#23313f", fontSize: 24, fontWeight: "900", marginTop: -8 },
  conversationTabsScroll: { flexGrow: 0, maxHeight: 58 },
  conversationTabs: { alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 9 },
  conversationTab: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 999, flexDirection: "row", height: 40, maxWidth: 190, paddingHorizontal: 12 },
  conversationTabActive: { backgroundColor: "#23313f" },
  conversationTabText: { color: "#6c6258", flexShrink: 1, fontSize: 11, fontWeight: "800" },
  conversationTabTextActive: { color: "#ffffff" },
  unreadBadge: { alignItems: "center", backgroundColor: "#c43f2f", borderRadius: 999, justifyContent: "center", marginLeft: 6, minHeight: 18, minWidth: 18, paddingHorizontal: 5 },
  unreadText: { color: "#ffffff", fontSize: 9, fontWeight: "900" },
  errorText: { color: "#8c2e2a", fontSize: 11, paddingHorizontal: 16, paddingTop: 8 },
  center: { alignItems: "center", flex: 1, justifyContent: "center", padding: 24 },
  emptyTitle: { color: "#23313f", fontSize: 15, fontWeight: "900", textAlign: "center" },
  emptyText: { color: "#81766a", fontSize: 12, lineHeight: 18, marginTop: 6, textAlign: "center" },
  messages: { flex: 1 },
  messagesContent: { padding: 14 },
  bubble: { borderRadius: 16, marginTop: 9, maxWidth: "84%", paddingHorizontal: 12, paddingVertical: 10 },
  bubbleMine: { alignSelf: "flex-end", backgroundColor: "#23313f" },
  bubbleOther: { alignSelf: "flex-start", backgroundColor: "#ffffff", borderColor: "#e4d8c8", borderWidth: 1 },
  bubbleSender: { color: "#9a723e", fontSize: 9, fontWeight: "900", marginBottom: 4 },
  bubbleSenderMine: { color: "#f0c987" },
  bubbleText: { color: "#23313f", fontSize: 14, lineHeight: 19 },
  bubbleTextMine: { color: "#ffffff" },
  bubbleTime: { color: "#81766a", fontSize: 9, marginTop: 5 },
  bubbleTimeMine: { color: "rgba(255,255,255,0.6)" },
  composer: { alignItems: "flex-end", backgroundColor: "#ffffff", borderTopColor: "#e1d8cc", borderTopWidth: 1, flexDirection: "row", gap: 9, padding: 12 },
  input: { backgroundColor: "#f7f3ec", borderColor: "#ddd4c8", borderRadius: 14, borderWidth: 1, color: "#23313f", flex: 1, fontSize: 14, maxHeight: 110, minHeight: 44, paddingHorizontal: 12, paddingVertical: 10 },
  sendButton: { alignItems: "center", backgroundColor: "#23313f", borderRadius: 14, justifyContent: "center", minHeight: 44, paddingHorizontal: 16 },
  sendText: { color: "#ffffff", fontSize: 12, fontWeight: "900" },
  disabled: { opacity: 0.42 },
});
