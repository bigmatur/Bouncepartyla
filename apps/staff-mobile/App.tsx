import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import * as Updates from "expo-updates";
import type { Session } from "@supabase/supabase-js";

import { AdminShell } from "./src/admin/AdminShell";

import { LoginScreen } from "./src/auth/LoginScreen";
import { DriverLocationTracker } from "./src/features/location/DriverLocationTracker";
import { getDriverInternalUnreadCount } from "./src/features/messenger/driverMessenger";
import { HomeScreen } from "./src/screens/HomeScreen";
import { DriverMessengerScreen } from "./src/screens/DriverMessengerScreen";
import { MoreScreen } from "./src/screens/MoreScreen";
import { ShiftScreen } from "./src/screens/ShiftScreen";
import { SupportChatScreen } from "./src/screens/SupportChatScreen";
import { loadMobileAccess, type MobileAccess } from "./src/lib/mobileAccess";
import { supabase } from "./src/lib/supabase";

type AppTab = "route" | "shift" | "chat" | "more";

function AppShell() {
  const [tab, setTab] =
    useState<AppTab>("route");

  const [immersive, setImmersive] =
    useState(false);

  const [chatUnread, setChatUnread] =
    useState(0);

  const [chatNoticeVisible, setChatNoticeVisible] =
    useState(false);

  const [messengerOpen, setMessengerOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const messengerOpenRef = useRef(messengerOpen);
  const messengerPollEpochRef = useRef(0);
  messengerOpenRef.current = messengerOpen;

  const loadUnreadCount = useCallback(async () => {
    if (AppState.currentState !== "active" || messengerOpenRef.current) return;
    const epoch = ++messengerPollEpochRef.current;
    try {
      const count = await getDriverInternalUnreadCount();
      if (AppState.currentState === "active" && !messengerOpenRef.current && messengerPollEpochRef.current === epoch) {
        setUnreadCount(Math.max(0, count));
      }
    } catch {
      // Retain the last known count when the messenger RPC is unavailable.
    }
  }, []);

  useEffect(() => {
    if (messengerOpen) {
      messengerPollEpochRef.current += 1;
      setUnreadCount(0);
      return;
    }

    const refreshIfActive = () => {
      if (AppState.currentState === "active") void loadUnreadCount();
    };
    refreshIfActive();
    const interval = setInterval(refreshIfActive, 8000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshIfActive();
      else messengerPollEpochRef.current += 1;
    });
    return () => {
      messengerPollEpochRef.current += 1;
      clearInterval(interval);
      subscription.remove();
    };
  }, [loadUnreadCount, messengerOpen]);

  const refreshChatUnread = useCallback(async () => {
    const result = await supabase.rpc(
      "get_my_staff_support_conversation",
    );

    if (result.error) {
      return;
    }

    const conversation = Array.isArray(result.data)
      ? result.data[0]
      : null;

    const nextUnread = Math.max(
      0,
      Number(conversation?.customer_unread_count || 0),
    );

    setChatUnread((previous) => {
      if (nextUnread > previous && tab !== "chat") {
        setChatNoticeVisible(true);
      }
      return nextUnread;
    });
  }, [tab]);

  useEffect(() => {
    if (tab === "chat") {
      return;
    }

    void refreshChatUnread();

    const interval = setInterval(() => {
      if (AppState.currentState === "active") {
        void refreshChatUnread();
      }
    }, 8000);

    return () => clearInterval(interval);
  }, [refreshChatUnread, tab]);

  const openChat = useCallback(() => {
    setMessengerOpen(false);
    setTab("chat");
    setChatUnread(0);
    setChatNoticeVisible(false);
  }, []);

  const clearChatUnread = useCallback(() => {
    setChatUnread(0);
    setChatNoticeVisible(false);
  }, []);

  return (
    <View style={styles.shell}>
      <View style={styles.screenArea}>
        {messengerOpen ? (
          <DriverMessengerScreen
            onClose={() => {
              setMessengerOpen(false);
            }}
          />
        ) : tab === "route" ? (
          <HomeScreen
            onImmersiveChange={
              setImmersive
            }
            onOpenMessenger={() =>
              openChat()
            }
          />
        ) : tab === "shift" ? (
          <ShiftScreen />
        ) : tab === "chat" ? (
          <SupportChatScreen
            onMessagesRead={clearChatUnread}
          />
        ) : (
          <MoreScreen
            unreadCount={unreadCount}
            onOpenMessenger={() =>
              setMessengerOpen(true)
            }
          />
        )}
      </View>

      {chatNoticeVisible && !immersive ? (
        <Pressable
          onPress={openChat}
          style={styles.chatNotice}
        >
          <View style={styles.chatNoticeCopy}>
            <Text style={styles.chatNoticeTitle}>
              New message from support
            </Text>
            <Text style={styles.chatNoticeText}>
              Tap to open Chat
            </Text>
          </View>
          <View style={styles.chatNoticeCount}>
            <Text style={styles.chatNoticeCountText}>
              {chatUnread}
            </Text>
          </View>
        </Pressable>
      ) : null}

      {!immersive ? (
        <SafeAreaView
          style={styles.tabSafeArea}
        >
          <View style={styles.tabBar}>
            <Pressable
              onPress={() => {
                setMessengerOpen(false);
                setTab("route");
              }}
              style={({ pressed }) => [
                styles.tabButton,

                tab === "route"
                  ? styles.tabButtonActive
                  : null,

                pressed
                  ? styles.pressed
                  : null,
              ]}
            >
              <Text
                style={[
                  styles.tabText,

                  tab === "route"
                    ? styles.tabTextActive
                    : null,
                ]}
              >
                Route
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                setMessengerOpen(false);
                setTab("shift");
              }}
              style={({ pressed }) => [
                styles.tabButton,

                tab === "shift"
                  ? styles.tabButtonActive
                  : null,

                pressed
                  ? styles.pressed
                  : null,
              ]}
            >
              <Text
                style={[
                  styles.tabText,

                  tab === "shift"
                    ? styles.tabTextActive
                    : null,
                ]}
              >
                Shift
              </Text>
            </Pressable>

            <Pressable
              onPress={openChat}
              style={({ pressed }) => [
                styles.tabButton,
                tab === "chat" ? styles.tabButtonActive : null,
                pressed ? styles.pressed : null,
              ]}
            >
              <Text style={[styles.tabText, tab === "chat" ? styles.tabTextActive : null]}>
                Chat
              </Text>
              {chatUnread > 0 && tab !== "chat" ? (
                <View style={styles.chatBadge}>
                  <Text style={styles.chatBadgeText}>
                    {chatUnread > 9 ? "9+" : chatUnread}
                  </Text>
                </View>
              ) : null}
            </Pressable>

            <Pressable
              onPress={() => {
                setMessengerOpen(false);
                setTab("more");
              }}
              style={({ pressed }) => [
                styles.tabButton,

                tab === "more"
                  ? styles.tabButtonActive
                  : null,

                pressed
                  ? styles.pressed
                  : null,
              ]}
            >
              <Text
                style={[
                  styles.tabText,

                  tab === "more"
                    ? styles.tabTextActive
                    : null,
                ]}
              >
                More
              </Text>

              {unreadCount > 0 ? (
                <View
                  style={styles.unreadBadge}
                >
                  <Text
                    style={styles.unreadBadgeText}
                  >
                    {unreadCount > 99
                      ? "99+"
                      : String(unreadCount)}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          </View>
        </SafeAreaView>
      ) : null}
    </View>
  );
}

export default function App() {
  const [session, setSession] =
    useState<Session | null>(null);

  const [access, setAccess] =
    useState<MobileAccess | null>(null);

  const [booting, setBooting] =
    useState(true);

  const [bootError, setBootError] =
    useState("");

  const bootAttemptRef = useRef(0);

  useEffect(() => {
    if (!Updates.isEnabled) return;

    let active = true;

    void Updates.checkForUpdateAsync()
      .then(async (result) => {
        if (!active || !result.isAvailable) return;
        await Updates.fetchUpdateAsync();
        if (active) await Updates.reloadAsync();
      })
      .catch((updateError) => {
        console.warn("[App] OTA update check failed:", updateError);
      });

    return () => {
      active = false;
    };
  }, []);

  const applySession = useCallback(
    async (
      nextSession: Session | null,
      attempt: number,
    ) => {
      if (attempt !== bootAttemptRef.current) {
        return;
      }

      setSession(nextSession);

      if (!nextSession?.user) {
        setAccess(null);
        setBootError("");
        setBooting(false);
        return;
      }

      try {
        const nextAccess =
          await loadMobileAccess(
            nextSession.user,
          );

        if (
          attempt !==
          bootAttemptRef.current
        ) {
          return;
        }

        setAccess(nextAccess);
        setBootError("");
      } catch (accessError) {
        if (
          attempt !==
          bootAttemptRef.current
        ) {
          return;
        }

        console.error(
          "[App] Failed to load mobile access:",
          accessError,
        );

        setAccess(null);
        setBootError(
          accessError instanceof Error
            ? accessError.message
            : "Could not load your staff access.",
        );
      } finally {
        if (
          attempt ===
          bootAttemptRef.current
        ) {
          setBooting(false);
        }
      }
    },
    [],
  );

  const bootstrapSession =
    useCallback(async () => {
      const attempt =
        ++bootAttemptRef.current;

      setBooting(true);
      setBootError("");

      try {
        const {
          data,
          error: sessionError,
        } =
          await supabase.auth.getSession();

        if (sessionError) {
          throw sessionError;
        }

        await applySession(
          data.session,
          attempt,
        );
      } catch (sessionError) {
        if (
          attempt !==
          bootAttemptRef.current
        ) {
          return;
        }

        console.error(
          "[App] Failed to restore session:",
          sessionError,
        );

        setSession(null);
        setAccess(null);
        setBooting(false);

        setBootError(
          sessionError instanceof Error
            ? sessionError.message
            : "Could not start the app.",
        );
      }
    }, [applySession]);

  useEffect(() => {
    void bootstrapSession();

    const {
      data: { subscription },
    } =
      supabase.auth.onAuthStateChange(
        (
          _event,
          nextSession,
        ) => {
          const attempt =
            ++bootAttemptRef.current;

          setBooting(true);
          setBootError("");

          void applySession(
            nextSession,
            attempt,
          );
        },
      );

    return () => {
      ++bootAttemptRef.current;
      subscription.unsubscribe();
    };
  }, [
    applySession,
    bootstrapSession,
  ]);

  if (booting) {
    return (
      <View style={styles.loading}>
        <StatusBar style="dark" />

        <ActivityIndicator
          size="large"
          color="#23313f"
        />

        <Text style={styles.loadingText}>
          Starting app…
        </Text>
      </View>
    );
  }

  if (bootError) {
    return (
      <SafeAreaView
        style={styles.bootErrorScreen}
      >
        <StatusBar style="dark" />

        <View style={styles.bootErrorCard}>
          <Text style={styles.bootErrorTitle}>
            Could not start the app
          </Text>

          <Text style={styles.bootErrorText}>
            {bootError}
          </Text>

          <Pressable
            accessibilityRole="button"
            onPress={() =>
              void bootstrapSession()
            }
            style={({ pressed }) => [
              styles.retryButton,
              pressed
                ? styles.pressed
                : null,
            ]}
          >
            <Text
              style={
                styles.retryButtonText
              }
            >
              Try Again
            </Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <>
      <StatusBar style="dark" />

      {session ? (
        access?.interface === "admin" ? (
          <AdminShell access={access} />
        ) : (
          <>
            <DriverLocationTracker />
            <AppShell />
          </>
        )
      ) : (
        <LoginScreen />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  loading: {
    alignItems: "center",
    backgroundColor: "#f5f1e8",
    flex: 1,
    gap: 12,
    justifyContent: "center",
  },

  loadingText: {
    color: "#6c6258",
    fontSize: 13,
    fontWeight: "700",
  },

  bootErrorScreen: {
    backgroundColor: "#f5f1e8",
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 24,
  },

  bootErrorCard: {
    backgroundColor: "#ffffff",
    borderRadius: 20,
    padding: 22,
  },

  bootErrorTitle: {
    color: "#23313f",
    fontSize: 20,
    fontWeight: "900",
  },

  bootErrorText: {
    color: "#6c6258",
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
  },

  retryButton: {
    alignItems: "center",
    backgroundColor: "#23313f",
    borderRadius: 14,
    justifyContent: "center",
    marginTop: 20,
    minHeight: 48,
    paddingHorizontal: 18,
  },

  retryButtonText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "900",
  },

  shell: {
    backgroundColor: "#f5f1e8",
    flex: 1,
  },

  screenArea: {
    flex: 1,
  },

  tabSafeArea: {
    backgroundColor:
      "rgba(245,241,232,0.98)",
  },

  tabBar: {
    backgroundColor: "#ffffff",
    borderRadius: 20,
    flexDirection: "row",
    gap: 6,
    marginBottom: 4,
    marginHorizontal: 12,
    padding: 6,
  },

  tabButton: {
    alignItems: "center",
    borderRadius: 15,
    flex: 1,
    justifyContent: "center",
    minHeight: 48,
    position: "relative",
  },

  chatBadge: {
    alignItems: "center",
    backgroundColor: "#c24a36",
    borderRadius: 10,
    justifyContent: "center",
    minWidth: 20,
    paddingHorizontal: 5,
    position: "absolute",
    right: 8,
    top: 5,
  },

  chatBadgeText: {
    color: "#ffffff",
    fontSize: 10,
    fontWeight: "900",
    lineHeight: 20,
  },

  chatNotice: {
    alignItems: "center",
    backgroundColor: "#23313f",
    borderRadius: 16,
    bottom: 92,
    flexDirection: "row",
    justifyContent: "space-between",
    left: 20,
    padding: 14,
    position: "absolute",
    right: 20,
    shadowColor: "#000000",
    shadowOpacity: 0.18,
    shadowRadius: 14,
  },

  chatNoticeCopy: {
    flex: 1,
  },

  chatNoticeTitle: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "900",
  },

  chatNoticeText: {
    color: "#dbe4eb",
    fontSize: 12,
    marginTop: 2,
  },

  chatNoticeCount: {
    alignItems: "center",
    backgroundColor: "#c9964f",
    borderRadius: 14,
    height: 28,
    justifyContent: "center",
    marginLeft: 10,
    minWidth: 28,
  },

  chatNoticeCountText: {
    color: "#23313f",
    fontSize: 12,
    fontWeight: "900",
  },

  tabButtonActive: {
    backgroundColor: "#23313f",
  },

  tabText: {
    color: "#81766a",
    fontSize: 12,
    fontWeight: "900",
  },

  tabTextActive: {
    color: "#ffffff",
  },

  unreadBadge: {
    position: "absolute",
    top: 6,
    right: 10,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 6,
    backgroundColor: "#c43f2f",
    alignItems: "center",
    justifyContent: "center",
  },

  unreadBadgeText: {
    color: "#ffffff",
    fontSize: 10,
    fontWeight: "900",
  },

  pressed: {
    opacity: 0.7,
  },
});
