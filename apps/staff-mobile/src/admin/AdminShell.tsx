import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import type { MobileAccess } from "../lib/mobileAccess";
import {
  consumeBookingOpenRequest,
  createNextBookingOpenRequest,
  type BookingOpenRequest,
} from "./bookingOpenRequestLifecycle";

import { AdminDashboardScreen } from "./screens/AdminDashboardScreen";
import { AdminBookingsScreen } from "./screens/AdminBookingsScreen";
import { AdminRoutesScreen } from "./screens/AdminRoutesScreen";
import { AdminMoreScreen } from "./screens/AdminMoreScreen";
import { AdminNewBookingScreen } from "./screens/AdminNewBookingScreen";
import { AdminMessengerModal } from "./screens/AdminMessengerModal";
import { AdminAvailabilityScreen } from "./screens/AdminAvailabilityScreen";

type AdminTab =
  | "dashboard"
  | "bookings"
  | "availability"
  | "routes"
  | "more";

const TABS: Array<{
  key: AdminTab;
  label: string;
  permission?: string;
}> = [
  {
    key: "dashboard",
    label: "Home",
    permission: "dashboard.view",
  },
  {
    key: "bookings",
    label: "Bookings",
    permission: "bookings.view",
  },
  {
    key: "availability",
    label: "Available",
    permission: "bookings.view",
  },
  {
    key: "routes",
    label: "Routes",
    permission: "routes.view",
  },
  {
    key: "more",
    label: "More",
  },
];

export function AdminShell({
  access,
}: {
  access: MobileAccess;
}) {
  const can = (permission?: string) =>
    !permission ||
    access.grantedPermissions.length === 0 ||
    access.grantedPermissions.includes(permission);

  const visibleTabs = useMemo(
    () => TABS.filter((item) => can(item.permission)),
    [access.grantedPermissions],
  );

  const [tab, setTab] = useState<AdminTab>(
    () => visibleTabs[0]?.key || "more",
  );

  const [newBookingOpen, setNewBookingOpen] =
    useState(false);
  const [newBookingDefaults, setNewBookingDefaults] = useState<{
    eventDate?: string;
    eventStartTime?: string;
    eventEndTime?: string;
    productIds?: string[];
  }>({});
  const [messengerOpen, setMessengerOpen] = useState(false);
  const [moreTarget, setMoreTarget] = useState<"menu" | "notifications">("menu");
  const [bookingOpenRequest, setBookingOpenRequest] =
    useState<BookingOpenRequest | null>(null);
  const bookingOpenRequestTokenRef = useRef(0);

  const handleBookingOpenRequestConsumed = useCallback((token: number) => {
    setBookingOpenRequest((current) =>
      consumeBookingOpenRequest(current, token),
    );
  }, []);

  const queueBookingOpenRequest = (bookingId: string) => {
    const next = createNextBookingOpenRequest(
      bookingOpenRequestTokenRef.current,
      bookingId,
    );

    if (!next.request) {
      return;
    }

    bookingOpenRequestTokenRef.current = next.nextToken;
    setBookingOpenRequest(next.request);
    setTab("bookings");
  };

  useEffect(() => {
    if (!visibleTabs.some((item) => item.key === tab)) {
      setTab(visibleTabs[0]?.key || "more");
    }
  }, [tab, visibleTabs]);

  if (newBookingOpen) {
    return (
      <View style={styles.shell}>
        <AdminNewBookingScreen
          initialEvent={{
            eventDate: newBookingDefaults.eventDate || "",
            eventStartTime: newBookingDefaults.eventStartTime || "",
            eventEndTime: newBookingDefaults.eventEndTime || "",
          }}
          initialProductIds={newBookingDefaults.productIds || []}
          onClose={() =>
            setNewBookingOpen(false)
          }
        />
      </View>
    );
  }

  const showNewBookingButton =
    can("bookings.create") &&
    (tab === "dashboard" || tab === "bookings");

  return (
    <View style={styles.shell}>
      <SafeAreaView style={styles.screenArea}>
        {tab === "dashboard" ? (
          <AdminDashboardScreen
            displayName={access.displayName}
            grantedPermissions={access.grantedPermissions}
            onOpenMessenger={() => setMessengerOpen(true)}
            onOpenNotifications={() => {
              setMoreTarget("notifications");
              setTab("more");
            }}
          />
        ) : tab === "bookings" ? (
          <AdminBookingsScreen
            grantedPermissions={access.grantedPermissions}
            bookingOpenRequest={bookingOpenRequest}
            onBookingOpenRequestConsumed={handleBookingOpenRequestConsumed}
          />
        ) : tab === "availability" ? (
          <AdminAvailabilityScreen
            onCreateBooking={can("bookings.create")
              ? (params) => {
                  setNewBookingDefaults(params);
                  setNewBookingOpen(true);
                }
              : undefined}
          />
        ) : tab === "routes" ? (
          <AdminRoutesScreen />
        ) : tab === "more" ? (
          <AdminMoreScreen
            key={moreTarget}
            role={access.role}
            grantedPermissions={access.grantedPermissions}
            initialSection={moreTarget}
            onOpenBooking={queueBookingOpenRequest}
          />
        ) : (
          <ComingSoon
            title={
              TABS.find(
                (item) =>
                  item.key === tab,
              )?.label || "Admin"
            }
          />
        )}

        {showNewBookingButton ? (
          <Pressable
            onPress={() => {
              setNewBookingDefaults({});
              setNewBookingOpen(true);
            }}
            style={({ pressed }) => [
              styles.newBookingButton,
              pressed
                ? styles.pressed
                : null,
            ]}
          >
            <Text
              style={
                styles.newBookingPlus
              }
            >
              +
            </Text>

            <Text
              style={
                styles.newBookingText
              }
            >
              New Booking
            </Text>
          </Pressable>
        ) : null}
      </SafeAreaView>

      <SafeAreaView
        style={styles.tabSafeArea}
      >
        <View style={styles.tabBar}>
          {visibleTabs.map((item) => (
            <Pressable
              key={item.key}
              onPress={() =>
                {
                  if (item.key === "more") setMoreTarget("menu");
                  setBookingOpenRequest(null);
                  setTab(item.key);
                }
              }
              style={({ pressed }) => [
                styles.tabButton,
                tab === item.key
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
                  tab === item.key
                    ? styles.tabTextActive
                    : null,
                ]}
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </SafeAreaView>

      <AdminMessengerModal
        visible={messengerOpen}
        canReply={access.grantedPermissions.includes("customers.edit")}
        onClose={() => setMessengerOpen(false)}
      />
    </View>
  );
}

function ComingSoon({
  title,
}: {
  title: string;
}) {
  return (
    <ScrollView
      style={styles.page}
      contentContainerStyle={
        styles.pageContent
      }
    >
      <Text style={styles.eyebrow}>
        BOUNCE PARTY LA
      </Text>

      <Text style={styles.title}>
        {title}
      </Text>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>
          {title} mobile
        </Text>

        <Text style={styles.cardText}>
          The admin navigation is
          connected. This screen is the
          next implementation step.
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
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
    gap: 4,
    marginBottom: 4,
    marginHorizontal: 8,
    padding: 5,
  },

  tabButton: {
    alignItems: "center",
    borderRadius: 15,
    flex: 1,
    justifyContent: "center",
    minHeight: 48,
    paddingHorizontal: 2,
  },

  tabButtonActive: {
    backgroundColor: "#23313f",
  },

  tabText: {
    color: "#81766a",
    fontSize: 10,
    fontWeight: "900",
  },

  tabTextActive: {
    color: "#ffffff",
  },

  pressed: {
    opacity: 0.7,
  },

  newBookingButton: {
    position: "absolute",
    right: 18,
    bottom: 14,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 18,
    borderRadius: 26,
    backgroundColor: "#23313f",

    shadowColor: "#000000",
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: {
      width: 0,
      height: 4,
    },

    elevation: 5,
  },

  newBookingPlus: {
    color: "#f0c987",
    fontSize: 24,
    fontWeight: "600",
    lineHeight: 25,
    marginRight: 7,
  },

  newBookingText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "900",
  },

  page: {
    backgroundColor: "#f5f1e8",
    flex: 1,
  },

  pageContent: {
    paddingBottom: 120,
    paddingHorizontal: 18,
    paddingTop: 62,
  },

  eyebrow: {
    color: "#b88645",
    fontSize: 11,
    fontWeight: "900",
    letterSpacing: 1.7,
  },

  title: {
    color: "#23313f",
    fontSize: 32,
    fontWeight: "900",
    marginTop: 6,
  },

  card: {
    backgroundColor: "#ffffff",
    borderRadius: 22,
    marginTop: 24,
    padding: 18,
  },

  cardTitle: {
    color: "#23313f",
    fontSize: 18,
    fontWeight: "900",
  },

  cardText: {
    color: "#81766a",
    fontSize: 13,
    lineHeight: 19,
    marginTop: 6,
  },

  signOutButton: {
    alignItems: "center",
    borderColor: "#cbbfaf",
    borderRadius: 16,
    borderWidth: 1,
    justifyContent: "center",
    marginTop: 18,
    minHeight: 50,
  },

  signOutText: {
    color: "#23313f",
    fontSize: 14,
    fontWeight: "900",
  },
});
