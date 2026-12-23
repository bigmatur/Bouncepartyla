import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import {
  ensureDriverInternalConversation,
  getDriverInternalConversation,
  getDriverInternalMessages,
  markDriverInternalConversationRead,
  normalizeDriverMessengerError,
  sendDriverInternalMessage,
  type DriverInternalMessage,
} from "../features/messenger/driverMessenger";

function messageTimestamp(value: string | null) {
  if (!value) {
    return "";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function sortMessages(messages: DriverInternalMessage[]) {
  return [...messages].sort((a, b) => {
    const aTime = new Date(a.sent_at || a.created_at).getTime();
    const bTime = new Date(b.sent_at || b.created_at).getTime();

    if (aTime === bTime) {
      return a.id.localeCompare(b.id);
    }

    return aTime - bTime;
  });
}

export function DriverMessengerScreen({
  onClose,
}: {
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [draft, setDraft] = useState("");
  const [messages, setMessages] = useState<DriverInternalMessage[]>([]);
  const scrollRef = useRef<ScrollView | null>(null);

  const isTransientNetworkError = useCallback((value: unknown) => {
    const text = normalizeDriverMessengerError(value).toLowerCase();

    return (
      text.includes("network request failed") ||
      text.includes("failed to fetch") ||
      text.includes("network error")
    );
  }, []);

  const loadConversation = useCallback(async (foregroundOnly = false) => {
    const existing = await getDriverInternalConversation();

    if (foregroundOnly && AppState.currentState !== "active") {
      return null;
    }

    if (existing?.id) {
      return existing.id;
    }

    return ensureDriverInternalConversation();
  }, []);

  const loadMessages = useCallback(async (targetConversationId: string, foregroundOnly = false) => {
    const rows = await getDriverInternalMessages({ limit: 80 });

    if (foregroundOnly && AppState.currentState !== "active") {
      return;
    }

    const sorted = sortMessages(rows);

    setMessages(sorted);

    if (targetConversationId) {
      await markDriverInternalConversationRead(targetConversationId);
    }
  }, []);

  const refresh = useCallback(async (options?: { silent?: boolean; foregroundOnly?: boolean }) => {
    const silent = Boolean(options?.silent);
    const foregroundOnly = Boolean(options?.foregroundOnly);

    if (foregroundOnly && AppState.currentState !== "active") {
      return;
    }

    if (!silent) {
      setError("");
    }

    try {
      const currentConversationId = await loadConversation(foregroundOnly);

      if (!currentConversationId || (foregroundOnly && AppState.currentState !== "active")) {
        return;
      }

      setConversationId(currentConversationId);

      await loadMessages(currentConversationId, foregroundOnly);
    } catch (refreshError) {
      if (
        silent &&
        conversationId &&
        messages.length > 0 &&
        isTransientNetworkError(refreshError)
      ) {
        return;
      }

      setError(normalizeDriverMessengerError(refreshError));
    }
  }, [conversationId, isTransientNetworkError, loadConversation, loadMessages, messages.length]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    let mounted = true;
    let wasActive = false;
    let initialized = false;
    let interval: ReturnType<typeof setInterval> | undefined;

    const stopPolling = () => {
      if (interval !== undefined) {
        clearInterval(interval);
        interval = undefined;
      }
    };

    const startPolling = () => {
      if (AppState.currentState !== "active") {
        return;
      }

      if (!initialized) {
        initialized = true;
        void refreshRef.current({ silent: false, foregroundOnly: true }).finally(() => {
          if (mounted) {
            setLoading(false);
          }
        });
      } else {
        void refreshRef.current({ silent: true, foregroundOnly: true });
      }

      stopPolling();
      interval = setInterval(() => {
        if (AppState.currentState === "active") {
          void refreshRef.current({ silent: true, foregroundOnly: true });
        }
      }, 8000);
    };

    const subscription = AppState.addEventListener("change", (state) => {
      const active = state === "active";
      if (active && !wasActive) {
        startPolling();
      } else if (!active) {
        stopPolling();
      }
      wasActive = active;
    });

    wasActive = AppState.currentState === "active";
    if (wasActive) {
      startPolling();
    }

    return () => {
      mounted = false;
      stopPolling();
      subscription.remove();
    };
  }, []);

  const sendMessage = useCallback(async () => {
    if (sending) {
      return;
    }

    const text = draft.trim();

    if (!text) {
      return;
    }

    setSending(true);
    setError("");

    try {
      await sendDriverInternalMessage(text);
      setDraft("");
      await refresh({ silent: false });
      requestAnimationFrame(() => {
        scrollRef.current?.scrollToEnd({ animated: true });
      });
    } catch (sendError) {
      setError(normalizeDriverMessengerError(sendError));
    } finally {
      setSending(false);
    }
  }, [draft, refresh, sending]);

  const orderedMessages = useMemo(() => sortMessages(messages), [messages]);

  useEffect(() => {
    if (loading) {
      return;
    }

    const frame = requestAnimationFrame(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    });

    return () => {
      cancelAnimationFrame(frame);
    };
  }, [loading, orderedMessages.length]);

  if (loading) {
    return (
      <View style={styles.loadingWrap}>
        <ActivityIndicator color="#23313f" size="large" />
        <Text style={styles.loadingText}>Loading chat…</Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={Platform.OS === "ios" ? 18 : 0}
      style={styles.screen}
    >
      <View style={styles.header}>
        <View>
          <Text style={styles.eyebrow}>INTERNAL CHAT</Text>
          <Text style={styles.title}>Driver ↔ Admin</Text>
        </View>

        <Pressable
          onPress={onClose}
          style={({ pressed }) => [styles.closeButton, pressed ? styles.pressed : null]}
        >
          <Text style={styles.closeButtonText}>Close</Text>
        </Pressable>
      </View>

      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      <ScrollView
        ref={scrollRef}
        style={styles.messagesWrap}
        contentContainerStyle={styles.messagesContent}
      >
        {orderedMessages.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>No messages yet</Text>
            <Text style={styles.emptyText}>
              Send a message to your admin team. New replies will appear here.
            </Text>
          </View>
        ) : (
          orderedMessages.map((message) => {
            const isMine = message.direction !== "outbound";

            return (
              <View
                key={message.id}
                style={[
                  styles.bubble,
                  isMine ? styles.bubbleMine : styles.bubbleAdmin,
                ]}
              >
                <Text style={styles.bubbleText}>{message.body_text || "(attachment)"}</Text>
                <Text style={styles.bubbleMeta}>{messageTimestamp(message.sent_at || message.created_at)}</Text>
              </View>
            );
          })
        )}
      </ScrollView>

      <View style={styles.composerWrap}>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder="Type message to admin..."
          placeholderTextColor="#9b9387"
          multiline
          maxLength={4000}
          style={styles.input}
        />

        <Pressable
          onPress={() => {
            void sendMessage();
          }}
          disabled={sending || !draft.trim() || !conversationId}
          style={({ pressed }) => [
            styles.sendButton,
            pressed ? styles.pressed : null,
            sending || !draft.trim() || !conversationId ? styles.disabled : null,
          ]}
        >
          <Text style={styles.sendText}>{sending ? "Sending..." : "Send"}</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: "#f5f1e8",
    paddingTop: 58,
  },

  header: {
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 10,
  },

  eyebrow: {
    color: "#b88645",
    fontSize: 11,
    fontWeight: "900",
    letterSpacing: 1.6,
  },

  title: {
    marginTop: 6,
    color: "#23313f",
    fontSize: 24,
    fontWeight: "900",
  },

  closeButton: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: "#d8cec0",
  },

  closeButtonText: {
    color: "#23313f",
    fontSize: 12,
    fontWeight: "800",
  },

  errorText: {
    color: "#8f2a2a",
    fontSize: 13,
    lineHeight: 18,
    marginHorizontal: 18,
    marginBottom: 8,
  },

  messagesWrap: {
    flex: 1,
  },

  messagesContent: {
    paddingHorizontal: 18,
    paddingBottom: 18,
  },

  emptyCard: {
    marginTop: 12,
    backgroundColor: "#fffaf2",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#eadfce",
    padding: 14,
  },

  emptyTitle: {
    color: "#23313f",
    fontSize: 14,
    fontWeight: "900",
  },

  emptyText: {
    color: "#7d7368",
    fontSize: 13,
    lineHeight: 18,
    marginTop: 6,
  },

  bubble: {
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 10,
    maxWidth: "84%",
  },

  bubbleMine: {
    backgroundColor: "#dff3df",
    alignSelf: "flex-end",
  },

  bubbleAdmin: {
    backgroundColor: "#ffffff",
    borderColor: "#e4d8c8",
    borderWidth: 1,
    alignSelf: "flex-start",
  },

  bubbleText: {
    color: "#23313f",
    fontSize: 14,
    lineHeight: 19,
  },

  bubbleMeta: {
    marginTop: 5,
    color: "#7d7368",
    fontSize: 11,
    fontWeight: "600",
  },

  composerWrap: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 16,
    borderTopWidth: 1,
    borderTopColor: "#e2d8cb",
    backgroundColor: "#f9f5ed",
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 10,
  },

  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: "#ffffff",
    borderRadius: 12,
    borderColor: "#d8cec0",
    borderWidth: 1,
    color: "#23313f",
    fontSize: 14,
  },

  sendButton: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: "#23313f",
    alignItems: "center",
    justifyContent: "center",
  },

  sendText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "900",
  },

  loadingWrap: {
    flex: 1,
    backgroundColor: "#f5f1e8",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },

  loadingText: {
    color: "#6c6258",
    fontSize: 13,
    fontWeight: "700",
  },

  disabled: {
    opacity: 0.45,
  },

  pressed: {
    opacity: 0.7,
  },
});
