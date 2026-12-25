import { normalizeBookingMarkerColor } from "../../lib/bookingMarkerColor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import * as Crypto from "expo-crypto";
import {
  ActivityIndicator,
  AppState,
  Alert,
  Image,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { supabase } from "../../lib/supabase";
import MobileBookingMarkerIcons, { normalizeBookingMarkerIcons, type MobileBookingMarkerIcon } from "../../components/MobileBookingMarkerIcons";
import { loadAdminBookingMarkersFromMobile, loadAdminBookingOptionDetailsFromMobile } from "../../lib/mobileApi";
import MobileOperationalOptionDetails, { normalizeOperationalOptionDetails, type MobileOperationalOptionDetail } from "../../components/MobileOperationalOptionDetails";
import { createMobileReadGeneration } from "../../lib/mobileAdminFreshReads";
import { createMobileAdminPosCoordinator, refreshAfterTerminalOutcome } from "../../lib/mobileAdminPosCoordinator";
import { createMobileAdminPosPendingStore } from "../../lib/mobileAdminPosPending";
import { authEventChangesActor, createMobilePaymentOperationState, financialSnapshotsMatch, isMobilePaymentContextCurrent, type MobileAtomicOutcome, type MobileFinancialSnapshot, type MobilePendingAdminPayment } from "../../lib/mobileAdminPosContract";
import {
  normalizeBookingId,
  shouldApplyResolvedBookingRequest,
  shouldIgnoreBookingOpenRequest,
  type BookingOpenRequest,
} from "../bookingOpenRequestLifecycle";
import {
  addBookingPaymentFromMobile,
  cancelAtomicMobileAdminPosPayment,
  checkAtomicMobileAdminPosPayment,
  executeAtomicMobileAdminPosPayment,
  getMobileAdminPosActorId,
  getMobileAdminPosEnvironmentKey,
  loadFreshAdminBookingFinancialSnapshotFromMobile,
  loadAdminBookingPaymentsFromMobile,
  cancelBookingFromMobile,
  loadBookingDiscountSettingsFromMobile,
  loadBookingPaymentSettingsFromMobile,
  setBookingArchivedFromMobile,
  updateBookingDiscountFromMobile,
  type MobileBookingDiscountSettings,
  type MobileBookingPaymentSettings,
} from "../../lib/mobileApi";

type BookingCustomer = {
  id?: string | null;
  full_name?: string | null;
  phone?: string | null;
  email?: string | null;
};

type BookingProduct = {
  id?: string | null;
  name?: string | null;
  image_url?: string | null;
};

type BookingItem = {
  id?: string | null;
  quantity?: number | null;
  unit_price?: number | string | null;
  subtotal?: number | string | null;
  products?: BookingProduct | BookingProduct[] | null;
};

type MobileAdminBooking = {
  id: string;
  markerIcons?: MobileBookingMarkerIcon[];
  markerColor?: string;
  booking_number?: string | null;
  status?: string | null;
  event_date?: string | null;
  event_start_time?: string | null;
  event_end_time?: string | null;
  setup_address?: string | null;
  setup_city?: string | null;
  setup_state?: string | null;
  setup_zip?: string | null;
  internal_notes?: string | null;
  subtotal?: number | string | null;
  delivery_fee?: number | string | null;
  tax_rate?: number | string | null;
  tax_amount?: number | string | null;
  total_amount?: number | string | null;
  deposit_amount?: number | string | null;
  amount_paid?: number | string | null;
  balance_due?: number | string | null;
  discount_amount?: number | string | null;
  payment_status?: string | null;
  archived_at?: string | null;
  cancellation_reason?: string | null;
  cancelled_at?: string | null;
  customers?: BookingCustomer | BookingCustomer[] | null;
  booking_items?: BookingItem[] | null;
};

type MobilePayment = {
  id: string;
  amount?: number | string | null;
  method?: string | null;
  status?: string | null;
  paid_at?: string | null;
  created_at?: string | null;
};

type BookingFilter =
  | "active"
  | "payment_due"
  | "today"
  | "upcoming"
  | "archived"
  | "all";

function firstRelation<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) {
    return value[0] || null;
  }

  return value || null;
}

function localDateISO() {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return "Date not available";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function formatDate(value: string | null | undefined) {
  if (!value) return "Date not set";

  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

function formatTime(value: string | null | undefined) {
  if (!value) return "--";

  const [hourRaw, minuteRaw] = value.split(":");
  const hours = Number(hourRaw);
  const minutes = Number(minuteRaw || 0);

  if (!Number.isFinite(hours)) return value;

  const suffix = hours >= 12 ? "PM" : "AM";
  const hour = hours % 12 || 12;
  return `${hour}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

function money(value: number | string | null | undefined) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return "$0.00";

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

function titleCase(value: string | null | undefined) {
  return String(value || "unknown")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function bookingLabel(booking: MobileAdminBooking) {
  return `#${booking.booking_number || booking.id.slice(0, 8)}`;
}

function addressText(booking: MobileAdminBooking) {
  return [
    booking.setup_address,
    booking.setup_city,
    booking.setup_state,
    booking.setup_zip,
  ]
    .filter(Boolean)
    .join(", ");
}

function productSummary(booking: MobileAdminBooking) {
  const items = booking.booking_items || [];

  if (items.length === 0) return "No products";

  return items
    .slice(0, 2)
    .map((item) => {
      const product = firstRelation(item.products);
      const quantity = Math.max(1, Number(item.quantity || 1));
      const quantityLabel = quantity > 1 ? ` × ${quantity}` : "";
      return `${product?.name || "Product"}${quantityLabel}`;
    })
    .join(" · ");
}

function firstProductImage(booking: MobileAdminBooking) {
  for (const item of booking.booking_items || []) {
    const product = firstRelation(item.products);
    if (product?.image_url) return product.image_url;
  }

  return null;
}

function isInactiveStatus(value: string | null | undefined) {
  return ["cancelled", "refunded", "closed"].includes(
    String(value || "").toLowerCase(),
  );
}

export function AdminBookingsScreen({
  grantedPermissions = [],
  bookingOpenRequest,
  onBookingOpenRequestConsumed,
}: {
  grantedPermissions?: string[];
  bookingOpenRequest?: BookingOpenRequest | null;
  onBookingOpenRequestConsumed?: (token: number) => void;
}) {
  const can = (permission: string) =>
    grantedPermissions.length === 0 || grantedPermissions.includes(permission);
  const today = useMemo(localDateISO, []);
  const [bookings, setBookings] = useState<MobileAdminBooking[]>([]);
  const [markerIconsByBookingId, setMarkerIconsByBookingId] = useState(new Map<string, MobileBookingMarkerIcon[]>());
  const [markerColorsByBookingId, setMarkerColorsByBookingId] = useState(new Map<string, string | undefined>());
  const [markerRevision, setMarkerRevision] = useState(0);
  const [selectedBooking, setSelectedBooking] =
    useState<MobileAdminBooking | null>(null);
  const selectedBookingWithMarkers = useMemo(() => selectedBooking ? { ...selectedBooking, markerIcons: markerIconsByBookingId.get(selectedBooking.id) || [], markerColor: markerColorsByBookingId.get(selectedBooking.id) } : null, [selectedBooking, markerIconsByBookingId, markerColorsByBookingId]);
  const markerBookingIds = useMemo(() => Array.from(new Set([...bookings.map(booking => booking.id), ...(selectedBooking ? [selectedBooking.id] : [])])).sort().join(","), [bookings, selectedBooking?.id]);
  const bookingListReadsRef = useRef(createMobileReadGeneration());
  const bookingTargetReadsRef = useRef(createMobileReadGeneration());
  const lastConsumedOpenRequestTokenRef = useRef(0);
  const latestOpenRequestTokenRef = useRef(0);
  const dismissedOpenRequestTokenRef = useRef(0);
  const activeOpenRequestTokenRef = useRef(0);
  const [filter, setFilter] = useState<BookingFilter>("active");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const consumeOpenRequest = useCallback(
    (token: number) => {
      lastConsumedOpenRequestTokenRef.current = Math.max(
        lastConsumedOpenRequestTokenRef.current,
        token,
      );
      onBookingOpenRequestConsumed?.(token);
    },
    [onBookingOpenRequestConsumed],
  );

  const openBookingFromRequest = useCallback(
    (booking: MobileAdminBooking, token: number) => {
      activeOpenRequestTokenRef.current = token;
      setSelectedBooking(booking);
      consumeOpenRequest(token);
    },
    [consumeOpenRequest],
  );

  const cancelPendingBookingOpen = useCallback(() => {
    bookingTargetReadsRef.current.invalidate();
    const token = Math.max(
      latestOpenRequestTokenRef.current,
      bookingOpenRequest?.token ?? 0,
    );
    dismissedOpenRequestTokenRef.current = Math.max(
      dismissedOpenRequestTokenRef.current,
      token,
    );
    if (token > lastConsumedOpenRequestTokenRef.current) {
      consumeOpenRequest(token);
    }
    activeOpenRequestTokenRef.current = 0;
  }, [bookingOpenRequest, consumeOpenRequest]);

  const openBookingDirectly = useCallback((booking: MobileAdminBooking) => {
    cancelPendingBookingOpen();
    setSelectedBooking(booking);
  }, [cancelPendingBookingOpen]);

  const closeBooking = useCallback(() => {
    cancelPendingBookingOpen();
    setSelectedBooking(null);
  }, [cancelPendingBookingOpen]);

  useEffect(() => {
    let active = true;
    setMarkerIconsByBookingId(new Map());
    setMarkerColorsByBookingId(new Map());
    if (markerBookingIds) {
      void loadAdminBookingMarkersFromMobile(markerBookingIds.split(",")).then(rows => {
        if (!active) return;
        setMarkerIconsByBookingId(new Map(rows.map(row => [row.id, normalizeBookingMarkerIcons(row.markerIcons)])));
        setMarkerColorsByBookingId(new Map(rows.map(row => [row.id, normalizeBookingMarkerColor(row.markerColor)])));
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [markerBookingIds, markerRevision]);

  const loadBookings = useCallback(async () => {
    const read = bookingListReadsRef.current.begin();
    setError("");

    const result = await supabase
      .from("bookings")
      .select(`
        id,
        booking_number,
        status,
        event_date,
        event_start_time,
        event_end_time,
        setup_address,
        setup_city,
        setup_state,
        setup_zip,
        internal_notes,
        subtotal,
        delivery_fee,
        tax_rate,
        tax_amount,
        total_amount,
        deposit_amount,
        amount_paid,
        balance_due,
        discount_amount,
        payment_status,
        archived_at,
        customers (
          id,
          full_name,
          phone,
          email
        ),
        booking_items (
          id,
          quantity,
          unit_price,
          subtotal,
          products (
            id,
            name,
            image_url
          )
        )
      `)
      .order("event_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(250);

    if (result.error) {
      throw new Error(result.error.message);
    }

    if (bookingListReadsRef.current.isCurrent(read)) {
      setBookings((result.data || []) as MobileAdminBooking[]);
      setMarkerRevision(current => current + 1);
    }
  }, []);

  useEffect(() => {
    void loadBookings()
      .catch((loadError) => {
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Could not load bookings.",
        );
      })
      .finally(() => setLoading(false));
  }, [loadBookings]);

  useEffect(() => {
    if (!bookingOpenRequest) {
      return;
    }

    const requestToken = bookingOpenRequest.token;
    const requestedBookingId = normalizeBookingId(bookingOpenRequest.bookingId);
    latestOpenRequestTokenRef.current = Math.max(
      latestOpenRequestTokenRef.current,
      requestToken,
    );

    if (!requestedBookingId) {
      consumeOpenRequest(requestToken);
      return;
    }

    if (
      shouldIgnoreBookingOpenRequest(
        requestToken,
        lastConsumedOpenRequestTokenRef.current,
      )
    ) {
      return;
    }

    const match = bookings.find((booking) => booking.id === requestedBookingId);
    if (match) {
      openBookingFromRequest(match, requestToken);
      return;
    }

    const read = bookingTargetReadsRef.current.begin();
    let active = true;

    const loadMissingBooking = async () => {
      try {
        const result = await supabase
          .from("bookings")
          .select(`
            id,
            booking_number,
            status,
            event_date,
            event_start_time,
            event_end_time,
            setup_address,
            setup_city,
            setup_state,
            setup_zip,
            internal_notes,
            subtotal,
            delivery_fee,
            tax_rate,
            tax_amount,
            total_amount,
            deposit_amount,
            amount_paid,
            balance_due,
            discount_amount,
            payment_status,
            archived_at,
            customers (
              id,
              full_name,
              phone,
              email
            ),
            booking_items (
              id,
              quantity,
              unit_price,
              subtotal,
              products (
                id,
                name,
                image_url
              )
            )
          `)
          .eq("id", requestedBookingId)
          .limit(1);

        if (result.error) {
          throw new Error(result.error.message);
        }

        if (!active) {
          return;
        }

        if (
          !shouldApplyResolvedBookingRequest({
            requestToken,
            lastConsumedToken: lastConsumedOpenRequestTokenRef.current,
            latestRequestToken: latestOpenRequestTokenRef.current,
            dismissedRequestToken: dismissedOpenRequestTokenRef.current,
            readIsCurrent: bookingTargetReadsRef.current.isCurrent(read),
          })
        ) {
          return;
        }

        const resolvedBooking = ((result.data || [])[0] || null) as MobileAdminBooking | null;

        if (!resolvedBooking) {
          consumeOpenRequest(requestToken);
          Alert.alert("Booking unavailable", "This booking could not be found or is no longer accessible.");
          return;
        }

        setBookings((current) =>
          current.some((booking) => booking.id === resolvedBooking.id)
            ? current
            : [resolvedBooking, ...current],
        );
        openBookingFromRequest(resolvedBooking, requestToken);
      } catch {
        if (
          active &&
          shouldApplyResolvedBookingRequest({
            requestToken,
            lastConsumedToken: lastConsumedOpenRequestTokenRef.current,
            latestRequestToken: latestOpenRequestTokenRef.current,
            dismissedRequestToken: dismissedOpenRequestTokenRef.current,
            readIsCurrent: bookingTargetReadsRef.current.isCurrent(read),
          })
        ) {
          consumeOpenRequest(requestToken);
          Alert.alert(
            "Could not open booking",
            "Please try opening this booking again.",
          );
        }
      }
    };

    void loadMissingBooking();

    return () => {
      active = false;
    };
  }, [bookings, bookingOpenRequest, consumeOpenRequest, openBookingFromRequest]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    void loadBookings()
      .catch((loadError) => {
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Could not refresh bookings.",
        );
      })
      .finally(() => setRefreshing(false));
  }, [loadBookings]);

  const filteredBookings = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return bookings.filter((booking) => {
      const archived = Boolean(booking.archived_at);
      const inactive = isInactiveStatus(booking.status);
      const date = String(booking.event_date || "");

      if (filter === "active" && (archived || inactive)) return false;
      if (
        filter === "payment_due" &&
        (archived || inactive || Number(booking.balance_due || 0) <= 0)
      ) {
        return false;
      }
      if (filter === "today" && date !== today) return false;
      if (filter === "upcoming" && (date < today || archived || inactive)) {
        return false;
      }
      if (filter === "archived" && !archived) return false;

      if (!normalizedQuery) return true;

      const customer = firstRelation(booking.customers);
      const searchable = [
        booking.booking_number,
        booking.status,
        booking.setup_address,
        booking.setup_city,
        booking.setup_zip,
        customer?.full_name,
        customer?.phone,
        customer?.email,
        productSummary(booking),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      return searchable.includes(normalizedQuery);
    });
  }, [bookings, filter, query, today]);

  const totalBalance = useMemo(
    () =>
      filteredBookings.reduce(
        (sum, booking) => sum + Number(booking.balance_due || 0),
        0,
      ),
    [filteredBookings],
  );

  return (
    <View style={styles.screen}>
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={refresh}
            tintColor="#23313f"
          />
        }
      >
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.eyebrow}>BOOKING OPERATIONS</Text>
            <Text style={styles.title}>Bookings</Text>
            <Text style={styles.subtitle}>
              Search and open booking details.
            </Text>
          </View>

          <View style={styles.countBadge}>
            <Text style={styles.countBadgeValue}>{filteredBookings.length}</Text>
            <Text style={styles.countBadgeLabel}>shown</Text>
          </View>
        </View>

        {can("bookings.view_financials") ? (
          <View style={styles.summaryCard}>
            <View>
              <Text style={styles.summaryLabel}>BALANCE DUE</Text>
              <Text style={styles.summaryValue}>{money(totalBalance)}</Text>
            </View>
            <Text style={styles.summaryMeta}>{bookings.length} loaded</Text>
          </View>
        ) : null}

        <View style={styles.searchBox}>
          <Text style={styles.searchIcon}>⌕</Text>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Customer, booking, phone, address..."
            placeholderTextColor="#9a8d7e"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.searchInput}
          />
          {query ? (
            <Pressable
              onPress={() => setQuery("")}
              style={({ pressed }) => [
                styles.clearButton,
                pressed ? styles.pressed : null,
              ]}
            >
              <Text style={styles.clearButtonText}>×</Text>
            </Pressable>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filters}
        >
          <FilterChip
            label="Active"
            selected={filter === "active"}
            onPress={() => setFilter("active")}
          />
          {can("bookings.view_financials") ? (
            <FilterChip
              label="Payment due"
              selected={filter === "payment_due"}
              onPress={() => setFilter("payment_due")}
            />
          ) : null}
          <FilterChip
            label="Today"
            selected={filter === "today"}
            onPress={() => setFilter("today")}
          />
          <FilterChip
            label="Upcoming"
            selected={filter === "upcoming"}
            onPress={() => setFilter("upcoming")}
          />
          <FilterChip
            label="Archived"
            selected={filter === "archived"}
            onPress={() => setFilter("archived")}
          />
          <FilterChip
            label="All"
            selected={filter === "all"}
            onPress={() => setFilter("all")}
          />
        </ScrollView>

        {loading ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator color="#23313f" />
            <Text style={styles.loadingText}>Loading bookings…</Text>
          </View>
        ) : error ? (
          <View style={styles.errorCard}>
            <Text style={styles.errorTitle}>Could not load bookings</Text>
            <Text style={styles.errorText}>{error}</Text>
            <Pressable
              onPress={refresh}
              style={({ pressed }) => [
                styles.retryButton,
                pressed ? styles.pressed : null,
              ]}
            >
              <Text style={styles.retryText}>Try again</Text>
            </Pressable>
          </View>
        ) : filteredBookings.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>No bookings found</Text>
            <Text style={styles.emptyText}>
              Try another search or filter.
            </Text>
          </View>
        ) : (
          <View style={styles.list}>
            {filteredBookings.map((booking) => (
              <BookingRow
                key={booking.id}
                booking={{ ...booking, markerIcons: markerIconsByBookingId.get(booking.id) || [], markerColor: markerColorsByBookingId.get(booking.id) }}
                showFinancials={can("bookings.view_financials")}
                onPress={() => openBookingDirectly(booking)}
              />
            ))}
          </View>
        )}
      </ScrollView>

      <BookingDetailsModal
        booking={selectedBookingWithMarkers}
        grantedPermissions={grantedPermissions}
        onClose={closeBooking}
        optionRevision={markerRevision}
        onBookingChanged={(nextBooking) => {
          setMarkerRevision(current => current + 1);
          bookingListReadsRef.current.invalidate();
          setSelectedBooking((current) => current && current.id === nextBooking.id ? nextBooking : current);
          setBookings((current) =>
            current.map((item) =>
              item.id === nextBooking.id ? nextBooking : item,
            ),
          );
        }}
      />
    </View>
  );
}

function FilterChip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.filterChip,
        selected ? styles.filterChipSelected : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <Text
        style={[
          styles.filterChipText,
          selected ? styles.filterChipTextSelected : null,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function BookingRow({
  booking,
  showFinancials,
  onPress,
}: {
  booking: MobileAdminBooking;
  showFinancials: boolean;
  onPress: () => void;
}) {
  const customer = firstRelation(booking.customers);
  const imageUrl = firstProductImage(booking);
  const balanceDue = Number(booking.balance_due || 0);
  const status = String(booking.status || "").toLowerCase();

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.bookingRow,
        booking.markerColor ? { borderColor: booking.markerColor + "45", backgroundColor: booking.markerColor + "10" } : null,
        pressed ? styles.pressed : null,
      ]}
    >
      {imageUrl ? (
        <Image
          source={{ uri: imageUrl }}
          style={styles.thumbnail}
          resizeMode="cover"
        />
      ) : (
        <View style={styles.thumbnailPlaceholder}>
          <Text style={styles.thumbnailPlaceholderText}>BP</Text>
        </View>
      )}

      <View style={styles.bookingCopy}>
        <View style={styles.bookingTopRow}>
          {booking.markerColor ? <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: booking.markerColor }} /> : null}
          <Text style={styles.bookingNumber}>{bookingLabel(booking)}</Text>
          <StatusBadge status={status} />
        </View>

        <Text style={styles.productTitle} numberOfLines={1}>
          {productSummary(booking)}
        </Text>
        <MobileBookingMarkerIcons icons={booking.markerIcons} size={20} maxItems={6} />

        <Text style={styles.customerText} numberOfLines={1}>
          {customer?.full_name || "Customer"}
        </Text>

        <Text style={styles.addressText} numberOfLines={1}>
          {addressText(booking) || "Address not available"}
        </Text>

        <View style={styles.bookingFooter}>
          <View>
            <Text style={styles.eventDate}>{formatDate(booking.event_date)}</Text>
            <Text style={styles.eventTime}>
              {formatTime(booking.event_start_time)} – {formatTime(booking.event_end_time)}
            </Text>
          </View>

          {showFinancials ? (
            <View style={styles.balanceCopy}>
              <Text style={styles.totalText}>{money(booking.total_amount)}</Text>
              {balanceDue > 0 ? (
                <Text style={styles.balanceText}>Balance {money(balanceDue)}</Text>
              ) : (
                <Text style={styles.paidText}>Paid</Text>
              )}
            </View>
          ) : null}
        </View>
      </View>

      <Text style={styles.chevron}>›</Text>
    </Pressable>
  );
}

function StatusBadge({ status }: { status: string }) {
  const positive = [
    "booked",
    "scheduled",
    "inventory_reserved",
    "installed",
    "pickup_scheduled",
  ].includes(status);

  const destructive = ["cancelled", "refunded"].includes(status);

  return (
    <View
      style={[
        styles.statusBadge,
        positive ? styles.statusBadgePositive : null,
        destructive ? styles.statusBadgeDestructive : null,
      ]}
    >
      <Text
        style={[
          styles.statusBadgeText,
          positive ? styles.statusBadgeTextPositive : null,
          destructive ? styles.statusBadgeTextDestructive : null,
        ]}
        numberOfLines={1}
      >
        {titleCase(status)}
      </Text>
    </View>
  );
}

function BookingDetailsModal({
  booking,
  optionRevision,
  grantedPermissions,
  onClose,
  onBookingChanged,
}: {
  booking: MobileAdminBooking | null;
  optionRevision: number;
  grantedPermissions: string[];
  onClose: () => void;
  onBookingChanged: (booking: MobileAdminBooking) => void;
}) {
  const [optionState, setOptionState] = useState<{ bookingId: string; actorId: string; revision: number; details: MobileOperationalOptionDetail[]; unavailable: boolean } | null>(null);
  const [savingArchive, setSavingArchive] = useState(false);
  const [savingCancel, setSavingCancel] = useState(false);
  const [cancellationReason, setCancellationReason] = useState("");
  const [payments, setPayments] = useState<MobilePayment[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsError, setPaymentsError] = useState("");
  const historyReadsRef = useRef(createMobileReadGeneration());
  const [paymentEditorOpen, setPaymentEditorOpen] = useState(false);
  const [paymentSettings, setPaymentSettings] =
    useState<MobileBookingPaymentSettings | null>(null);
  const [paymentSettingsLoading, setPaymentSettingsLoading] = useState(false);
  const [paymentSettingsError, setPaymentSettingsError] = useState("");
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [paymentNote, setPaymentNote] = useState("");
  const [savingPayment, setSavingPayment] = useState(false);
  const [actorId, setActorId] = useState<string | null>(null);
  const [financialSnapshot, setFinancialSnapshot] = useState<MobileFinancialSnapshot | null>(null);
  const [editorSnapshot, setEditorSnapshot] = useState<MobileFinancialSnapshot | null>(null);
  const [pendingPayment, setPendingPayment] = useState<MobilePendingAdminPayment | null>(null);
  const [pendingStorageReady, setPendingStorageReady] = useState(false);
  const [pendingError, setPendingError] = useState("");
  const [pendingInfo, setPendingInfo] = useState("");
  const [pendingBusy, setPendingBusy] = useState(false);
  const operationsRef = useRef(createMobilePaymentOperationState(booking?.id || null));
  const snapshotReadsRef = useRef(createMobileReadGeneration());
  const actorRef = useRef<string | null>(null);
  const bookingRef = useRef<string | null>(booking?.id || null);
  const mountedRef = useRef(false);
  const authEventSeenRef = useRef(false);
  const checkPendingStatusRef = useRef<() => void>(() => undefined);
  const recoveryAttemptRef = useRef("");
  operationsRef.current.updateBooking(booking?.id || null);
  bookingRef.current = booking?.id || null;
  const pendingStore = useMemo(() => createMobileAdminPosPendingStore(AsyncStorage, getMobileAdminPosEnvironmentKey()), []);
  const coordinator = useMemo(() => {
    const assertCurrent = async (pending: MobilePendingAdminPayment, actor: string) => {
      const epoch = operationsRef.current.epoch;
      if (pending.actorId !== actor || bookingRef.current !== pending.bookingId || actorRef.current !== actor) throw new Error("The active account or booking changed.");
      const current = await getMobileAdminPosActorId();
      if (current !== actor || actorRef.current !== actor || bookingRef.current !== pending.bookingId || operationsRef.current.epoch !== epoch || !mountedRef.current) throw new Error("The active account or booking changed. No recovery request was sent.");
    };
    return createMobileAdminPosCoordinator(pendingStore, {
      execute: async (pending, actor) => { await assertCurrent(pending, actor); const result = await executeAtomicMobileAdminPosPayment(pending, actor); if (!result.success) throw new Error(result.error); return result.data; },
      status: async (pending, actor) => { await assertCurrent(pending, actor); const result = await checkAtomicMobileAdminPosPayment(pending, actor); if (!result.success) throw new Error(result.error); return result.data; },
      cancel: async (pending, actor) => { await assertCurrent(pending, actor); const result = await cancelAtomicMobileAdminPosPayment(pending, actor, "cancelled_in_mobile_pos_recovery_ui"); if (!result.success) throw new Error(result.error); return result.data; },
    });
  }, [pendingStore]);

  const optionBookingId = booking?.id || null;
  const optionDetailsAllowed = grantedPermissions.includes("bookings.view");
  const currentOptionState = optionDetailsAllowed && optionState && optionState.bookingId === optionBookingId && optionState.actorId === actorId && optionState.revision === optionRevision ? optionState : null;
  const optionDetails = currentOptionState?.details || [];
  const unlinkedOptions = optionDetails.filter(detail => !detail.bookingItemId || !(booking?.booking_items || []).some(item => item.id === detail.bookingItemId));
  useEffect(() => {
    let active = true;
    setOptionState(null);
    if (!actorId || !optionBookingId || !optionDetailsAllowed) return;
    const identity = { bookingId: optionBookingId, actorId, revision: optionRevision };
    void loadAdminBookingOptionDetailsFromMobile(optionBookingId, actorId).then(result => {
      if (!active || actorRef.current !== actorId || bookingRef.current !== optionBookingId) return;
      setOptionState({ ...identity, details: normalizeOperationalOptionDetails(result?.details), unavailable: !result || (Array.isArray(result.details) && result.details.length > 600) });
    }).catch(() => {
      if (active && actorRef.current === actorId && bookingRef.current === optionBookingId) setOptionState({ ...identity, details: [], unavailable: true });
    });
    return () => { active = false; };
  }, [actorId, optionBookingId, optionRevision, optionDetailsAllowed]);

  const [discountEditorOpen, setDiscountEditorOpen] = useState(false);
  const [discountSettings, setDiscountSettings] =
    useState<MobileBookingDiscountSettings | null>(null);
  const [discountSettingsLoading, setDiscountSettingsLoading] = useState(false);
  const [discountSettingsError, setDiscountSettingsError] = useState("");
  const [discountAmount, setDiscountAmount] = useState("");
  const [discountPassword, setDiscountPassword] = useState("");
  const [savingDiscount, setSavingDiscount] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void getMobileAdminPosActorId().then(id => {
      if (active && !authEventSeenRef.current) { actorRef.current = id; setActorId(id); }
    }).catch(error => { if (active) setPendingError(error instanceof Error ? error.message : "Sign in to restore pending payments."); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      authEventSeenRef.current = true;
      const next = session?.user.id || null;
      if (!authEventChangesActor(actorRef.current, next)) return;
      actorRef.current = next;
      operationsRef.current.invalidate();
      setActorId(next); setPendingPayment(null); setPendingStorageReady(false);
      setFinancialSnapshot(null); setEditorSnapshot(null); setPaymentEditorOpen(false);
      setPayments([]); setPaymentsError(""); setPaymentsLoading(false);
      setPaymentSettings(null); setPaymentSettingsLoading(false); setPaymentSettingsError("");
      setPaymentAmount(""); setPaymentMethod(""); setPaymentNote("");
      setSavingPayment(false); setPendingBusy(false); setPendingError(""); setPendingInfo("");
      recoveryAttemptRef.current = "";
    });
    return () => { active = false; mountedRef.current = false; subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    let active = true;
    setPendingStorageReady(false); setPendingPayment(null); setPendingError(""); setPendingInfo("");
    if (actorId && booking?.id) void coordinator.getActive(actorId).then(pending => {
      if (active) { setPendingPayment(pending); setPendingStorageReady(true); }
    }).catch(error => { if (active) setPendingError(error instanceof Error ? error.message : "Pending payment storage is unavailable."); });
    return () => { active = false; };
  }, [actorId, booking?.id, coordinator]);

  useEffect(() => {
    if (!actorId || !booking?.id) return;
    let active = true;
    const epoch = operationsRef.current.epoch;
    const read = snapshotReadsRef.current.begin();
    void loadFreshAdminBookingFinancialSnapshotFromMobile(booking.id, actorId).then(result => {
      if (!active || !mountedRef.current || actorRef.current !== actorId || bookingRef.current !== booking.id || operationsRef.current.epoch !== epoch || !snapshotReadsRef.current.isCurrent(read)) return;
      if (result.success) setFinancialSnapshot(result.data);
      else { setFinancialSnapshot(null); setPendingError(result.error); }
    }).catch(error => {
      if (!active || !mountedRef.current || actorRef.current !== actorId || bookingRef.current !== booking.id || operationsRef.current.epoch !== epoch || !snapshotReadsRef.current.isCurrent(read)) return;
      setFinancialSnapshot(null); setPendingError(error instanceof Error ? error.message : "Could not load booking financial state.");
    });
    return () => { active = false; };
  }, [actorId, booking?.id]);

  useEffect(() => {
    if (!actorId || !booking || !pendingStorageReady || !pendingPayment || pendingPayment.bookingId !== booking.id) return;
    const key = `${actorId}:${booking.id}:${pendingPayment.payload.requestId}`;
    if (recoveryAttemptRef.current !== key) { recoveryAttemptRef.current = key; checkPendingStatusRef.current(); }
  }, [actorId, booking?.id, pendingPayment, pendingStorageReady]);

  useEffect(() => {
    const app = AppState.addEventListener("change", state => { if (state === "active") checkPendingStatusRef.current(); });
    const network = NetInfo.addEventListener(state => { if (state.isConnected && state.isInternetReachable !== false) checkPendingStatusRef.current(); });
    return () => { app.remove(); network(); };
  }, []);

  useEffect(() => {
    let active = true;
    const bookingId = booking?.id;

    if (!bookingId || !actorId) {
      setPayments([]);
      setPaymentsError("");
      setPaymentsLoading(false);

      return () => {
        active = false;
      };
    }

    const loadPayments = async () => {
      const readEpoch = operationsRef.current.epoch;
      const read = historyReadsRef.current.begin();
      setPaymentsLoading(true);
      setPaymentsError("");

      const result = await loadAdminBookingPaymentsFromMobile(bookingId, actorId);

      if (!active || !mountedRef.current || actorRef.current !== actorId || bookingRef.current !== bookingId || operationsRef.current.epoch !== readEpoch || !historyReadsRef.current.isCurrent(read)) return;

      if (!result.success || !result.data) {
        setPayments([]);
        setPaymentsError(result.error || "Could not load payments.");
      } else {
        setPayments((result.data.payments || []) as MobilePayment[]);
      }

      setPaymentsLoading(false);
    };

    void loadPayments();

    return () => {
      active = false;
    };
  }, [actorId, booking?.id]);

  useEffect(() => {
    setPaymentEditorOpen(false);
    setPaymentSettings(null);
    setPaymentSettingsError("");
    setPaymentAmount("");
    setPaymentMethod("");
    setPaymentNote("");
    setSavingPayment(false);
    setPendingBusy(false);
    setFinancialSnapshot(null);
    setEditorSnapshot(null);
    recoveryAttemptRef.current = "";

    setDiscountEditorOpen(false);
    setDiscountSettings(null);
    setDiscountSettingsError("");
    setDiscountAmount("");
    setDiscountPassword("");
    setSavingDiscount(false);
  }, [booking?.id]);

  if (!booking) return null;

  const can = (permission: string) =>
    grantedPermissions.length === 0 || grantedPermissions.includes(permission);
  const canViewFinancials = can("bookings.view_financials");
  const canViewPayments = can("payments.view");
  const canCreatePayments = can("payments.create");
  const canEditBooking = can("bookings.edit");
  const canCancelBooking = can("bookings.cancel");
  const canViewInternalNotes = can("bookings.view_internal_notes");

  const customer = firstRelation(booking.customers);
  const isContextCurrent = (actor: string, bookingId: string, epoch: number) => isMobilePaymentContextCurrent(
    { actorId: actor, bookingId, epoch },
    { actorId: actorRef.current || "", bookingId: bookingRef.current || "", epoch: operationsRef.current.epoch },
    mountedRef.current,
  );
  const refreshFinancialSnapshot = async (actor: string, epoch: number) => {
    const read = snapshotReadsRef.current.begin();
    const result = await loadFreshAdminBookingFinancialSnapshotFromMobile(booking.id, actor);
    if (!result.success) throw new Error(result.error);
    if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, booking.id, epoch) || !snapshotReadsRef.current.isCurrent(read)) throw new Error("Booking financial refresh was superseded or the account changed.");
    setFinancialSnapshot(result.data);
    onBookingChanged({ ...booking, total_amount: result.data.totalAmount, amount_paid: result.data.amountPaid, balance_due: result.data.balanceDue });
    return result.data;
  };
  const refreshPaymentHistory = async (actor: string, epoch: number) => {
    const read = historyReadsRef.current.begin();
    const result = await loadAdminBookingPaymentsFromMobile(booking.id, actor);
    if (!result.success || !result.data) throw new Error(result.error || "Could not refresh payment history.");
    if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, booking.id, epoch) || !historyReadsRef.current.isCurrent(read)) throw new Error("Payment history refresh was superseded or the account changed.");
    setPayments(result.data.payments as MobilePayment[]); setPaymentsError(""); setPaymentsLoading(false);
  };
  const verifyPendingStorage = async () => {
    if (!actorId) return;
    const epoch = operationsRef.current.epoch;
    try {
      const current = await coordinator.getActive(actorId);
      if (!isContextCurrent(actorId, booking.id, epoch)) return;
      setPendingPayment(current); setPendingStorageReady(true); setPendingError("");
    } catch (error) {
      if (!isContextCurrent(actorId, booking.id, epoch)) return;
      setPendingStorageReady(false); setPendingError(error instanceof Error ? error.message : "Pending payment storage is unavailable.");
    }
  };
  const applyPendingOperation = async (action: "retry" | "status" | "cancel", displayed: MobilePendingAdminPayment | null, showErrors: boolean) => {
    if (!actorId || !pendingStorageReady || !canCreatePayments || operationsRef.current.isBusy("recovery")) return;
    const actor = actorId, id = booking.id, epoch = operationsRef.current.epoch;
    if (!displayed) { if (action === "status") await verifyPendingStorage(); return; }
    const token = operationsRef.current.begin("recovery");
    if (!token) return;
    setPendingBusy(true); setPendingError(""); setPendingInfo("");
    let confirmed: MobileAtomicOutcome | null = null;
    try {
      if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, id, epoch)) throw new Error("The active account or booking changed.");
      const result = await coordinator.recover(actor, id, action, displayed, () => { if (!isContextCurrent(actor, id, epoch)) throw new Error("This recovery belongs to an inactive booking context."); });
      if (result.outcome?.terminal && result.outcome.authoritative) confirmed = result.outcome;
      if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, id, epoch)) return;
      setPendingPayment(result.pending);
      if (result.outcome?.terminal && result.error) { setPendingStorageReady(false); setPendingError(result.error); }
      if (result.outcome?.terminal && result.outcome.authoritative) {
        setFinancialSnapshot(null);
        const refreshed = await refreshAfterTerminalOutcome(result.outcome, () => Promise.all([refreshPaymentHistory(actor, epoch), refreshFinancialSnapshot(actor, epoch)]));
        if (!isContextCurrent(actor, id, epoch)) return;
        const message = result.outcome.success ? "Payment confirmed by the server." : result.outcome.code === "REQUEST_CANCELLED" ? "Payment request cancelled. No refund was issued." : "Payment rejected because the financial state changed.";
        const full = [message, refreshed.refreshError ? `Booking refresh failed: ${refreshed.refreshError}` : "", result.error || ""].filter(Boolean).join(" ");
        setPendingInfo(full); setPaymentEditorOpen(false);
        if (showErrors) Alert.alert("Server outcome confirmed", full);
      } else if (result.error) {
        if (!result.pending) setPendingStorageReady(false);
        setPendingError(result.error);
        if (showErrors) Alert.alert("Payment still unresolved", result.error);
      } else if (result.outcome) setPendingInfo(result.outcome.code === "REQUEST_IN_PROGRESS" ? "The server is still processing this payment." : "No server request record yet. Retry uses the same saved request.");
    } catch (error) {
      if (isContextCurrent(actor, id, epoch)) {
        const message = error instanceof Error ? error.message : "Payment outcome could not be verified.";
        if (confirmed) setPendingInfo(`Server outcome ${confirmed.code} was confirmed, but local finalization failed: ${message}`);
        else setPendingError(message);
      }
    } finally { if (operationsRef.current.finish("recovery", token) && isContextCurrent(actor, id, epoch)) setPendingBusy(false); }
  };
  const checkPendingStatus = () => { void applyPendingOperation("status", pendingPayment, false); };
  checkPendingStatusRef.current = () => checkPendingStatus();
  const confirmPendingCancellation = (pending: MobilePendingAdminPayment) => {
    const displayed = JSON.parse(JSON.stringify(pending)) as MobilePendingAdminPayment;
    const actor = actorId, id = booking.id, epoch = operationsRef.current.epoch;
    Alert.alert("Cancel payment request?", "This cancels only the unresolved request. It does not refund or reverse money already received.", [
      { text: "Keep request", style: "cancel" },
      { text: "Cancel request", style: "destructive", onPress: () => { if (actor && isContextCurrent(actor, id, epoch)) void applyPendingOperation("cancel", displayed, true); } },
    ]);
  };

  const openDiscountEditor = async () => {
    if (savingDiscount) return;

    setDiscountEditorOpen(true);
    setDiscountAmount(Number(booking.discount_amount || 0).toFixed(2));
    setDiscountPassword("");
    setDiscountSettingsError("");

    if (discountSettings) {
      return;
    }

    setDiscountSettingsLoading(true);

    const result = await loadBookingDiscountSettingsFromMobile();

    setDiscountSettingsLoading(false);

    if (!result.success || !result.data) {
      setDiscountSettingsError(
        result.error || "Could not load discount settings.",
      );
      return;
    }

    setDiscountSettings(result.data);
  };

  const submitDiscount = async () => {
    if (savingDiscount) return;

    const normalizedAmount = Number(
      String(discountAmount || "").replace(",", "."),
    );
    const subtotal = Number(booking.subtotal || 0);

    if (
      !Number.isFinite(normalizedAmount) ||
      normalizedAmount < 0 ||
      normalizedAmount > subtotal
    ) {
      Alert.alert(
        "Invalid discount",
        `Discount must be between ${money(0)} and ${money(subtotal)}.`,
      );
      return;
    }

    const currentDiscount = Number(booking.discount_amount || 0);
    const changed =
      normalizedAmount.toFixed(2) !== currentDiscount.toFixed(2);

    if (!changed) {
      setDiscountEditorOpen(false);
      return;
    }

    if (
      discountSettings?.passwordEnabled &&
      !String(discountPassword || "").trim()
    ) {
      Alert.alert(
        "Authorization required",
        "Enter the discount authorization password.",
      );
      return;
    }

    setSavingDiscount(true);

    const result = await updateBookingDiscountFromMobile({
      bookingId: booking.id,
      discountAmount: normalizedAmount,
      discountPassword,
    });

    setSavingDiscount(false);

    if (!result.success || !result.data) {
      Alert.alert(
        "Discount not updated",
        result.error || "Could not update discount.",
      );
      return;
    }

    onBookingChanged({
      ...booking,
      discount_amount: result.data.discountAmount,
      tax_amount: result.data.taxAmount,
      total_amount: result.data.totalAmount,
      balance_due: result.data.balanceDue,
    });
    setFinancialSnapshot(null);
    if (actorId) {
      const actor = actorId, id = booking.id, epoch = operationsRef.current.epoch;
      const read = snapshotReadsRef.current.begin();
      void loadFreshAdminBookingFinancialSnapshotFromMobile(id, actor).then(fresh => {
        if (!isContextCurrent(actor, id, epoch) || !snapshotReadsRef.current.isCurrent(read)) return;
        if (fresh.success) setFinancialSnapshot(fresh.data);
        else setPendingError(fresh.error);
      }).catch(error => {
        if (isContextCurrent(actor, id, epoch) && snapshotReadsRef.current.isCurrent(read)) setPendingError(error instanceof Error ? error.message : "Could not refresh financial state.");
      });
    }

    setDiscountEditorOpen(false);
    setDiscountPassword("");

    Alert.alert(
      "Discount updated",
      `Discount is now ${money(result.data.discountAmount)}. Remaining balance: ${money(result.data.balanceDue)}.`,
    );
  };

  const openPaymentEditor = async () => {
    if (savingPayment || operationsRef.current.isBusy("payment") || !pendingStorageReady || !actorId || !canCreatePayments) return;
    const actor = actorId, id = booking.id, epoch = operationsRef.current.epoch;
    try {
      const active = await coordinator.getActive(actor);
      if (!isContextCurrent(actor, id, epoch)) return;
      setPendingPayment(active);
      if (active) { setPendingError("Resolve the existing payment request before creating another."); return; }
      const snapshot = await refreshFinancialSnapshot(actor, epoch);
      if (!isContextCurrent(actor, id, epoch)) return;
      setEditorSnapshot({ ...snapshot });
      setPaymentAmount(snapshot.balanceDue.toFixed(2));
    } catch (error) {
      if (!isContextCurrent(actor, id, epoch)) return;
      setPendingError(error instanceof Error ? error.message : "Could not refresh booking financial state.");
      return;
    }

    setPaymentEditorOpen(true);
    setPaymentNote("");
    setPaymentSettingsError("");

    if (paymentSettings) {
      if (!paymentMethod && paymentSettings.paymentMethods[0]?.method) {
        setPaymentMethod(paymentSettings.paymentMethods[0].method);
      }
      return;
    }

    setPaymentSettingsLoading(true);
    const result = await loadBookingPaymentSettingsFromMobile(actor);
    if (!isContextCurrent(actor, id, epoch)) return;
    setPaymentSettingsLoading(false);

    if (!result.success || !result.data) {
      setPaymentSettingsError(
        result.error || "Could not load payment settings.",
      );
      return;
    }

    setPaymentSettings(result.data);

    if (result.data.paymentMethods[0]?.method) {
      setPaymentMethod(result.data.paymentMethods[0].method);
    }
  };

  const submitPayment = async () => {
    if (savingPayment || operationsRef.current.isBusy("payment") || !pendingStorageReady || !actorId || !canCreatePayments) return;
    const actor = actorId, id = booking.id, epoch = operationsRef.current.epoch;

    const normalizedAmount = Number(
      String(paymentAmount || "").replace(",", "."),
    );

    if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
      Alert.alert(
        "Invalid amount",
        "Payment amount must be greater than 0.",
      );
      return;
    }

    if (!paymentMethod) {
      Alert.alert(
        "Payment method required",
        "Choose a payment method.",
      );
      return;
    }

    const token = operationsRef.current.begin("payment");
    if (!token) return;
    setSavingPayment(true); setPendingError(""); setPendingInfo("");
    let confirmed: MobileAtomicOutcome | null = null;
    try {
      if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, id, epoch)) throw new Error("The signed-in account or booking changed.");
      if (paymentMethod.trim().toLowerCase() === "stripe") {
        const stripe = await coordinator.runIfNoPending(actor, async () => {
          if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, id, epoch)) throw new Error("The account or booking changed before Stripe checkout.");
          const response = await addBookingPaymentFromMobile({ bookingId: id, amount: normalizedAmount, baseAmount: normalizedAmount, tipAmount: 0, method: paymentMethod, note: paymentNote, discountAmount: Number(booking.discount_amount || 0), expectedActorId: actor });
          if (!response.success || !response.data) throw new Error(response.error || "Could not start Stripe checkout.");
          return response.data;
        });
        if (!isContextCurrent(actor, id, epoch)) return;
        if (!stripe.started) { setPendingPayment(stripe.pending); throw new Error("Resolve the pending payment before starting Stripe checkout."); }
        if (stripe.value.stripeCheckoutUrl) {
          const url = stripe.value.stripeCheckoutUrl;
          const canOpen = await Linking.canOpenURL(url);
          if (!isContextCurrent(actor, id, epoch)) return;
          if (canOpen) await Linking.openURL(url); else Alert.alert("Stripe checkout", "Could not open the Stripe checkout page.");
        }
        if (isContextCurrent(actor, id, epoch)) setPaymentEditorOpen(false);
        return;
      }
      const fresh = await refreshFinancialSnapshot(actor, epoch);
      if (!isContextCurrent(actor, id, epoch)) return;
      if (!financialSnapshotsMatch(editorSnapshot, fresh)) {
        setEditorSnapshot(null); setPaymentEditorOpen(false); setPaymentAmount("");
        setPendingError("Booking financial values changed. Review the refreshed balance and reopen the payment editor.");
        return;
      }
      const pending: MobilePendingAdminPayment = {
        version: 1, environmentKey: pendingStore.environmentKey, actorId: actor, bookingId: id, createdAt: new Date().toISOString(),
        payload: { bookingId: id, requestId: Crypto.randomUUID().toLowerCase(), amount: normalizedAmount, baseAmount: normalizedAmount, tipAmount: 0, method: paymentMethod.trim().toLowerCase(), note: paymentNote.trim(), expectedTotalAmount: fresh.totalAmount, expectedAmountPaid: fresh.amountPaid, expectedBalanceDue: fresh.balanceDue },
      };
      setPaymentEditorOpen(false);
      const result = await coordinator.beginIfSnapshotMatches(pending, editorSnapshot, fresh, () => { if (!isContextCurrent(actor, id, epoch)) throw new Error("This payment belongs to an inactive booking context."); });
      if (result.outcome?.terminal && result.outcome.authoritative) confirmed = result.outcome;
      if (await getMobileAdminPosActorId() !== actor || !isContextCurrent(actor, id, epoch)) return;
      setPendingPayment(result.pending);
      if (result.outcome?.terminal && result.error) { setPendingStorageReady(false); setPendingError(result.error); }
      if (result.outcome?.terminal && result.outcome.authoritative) {
        setFinancialSnapshot(null);
        const refreshed = await refreshAfterTerminalOutcome(result.outcome, () => Promise.all([refreshPaymentHistory(actor, epoch), refreshFinancialSnapshot(actor, epoch)]));
        if (!isContextCurrent(actor, id, epoch)) return;
        const message = result.outcome.success ? "Payment confirmed by the server." : `Payment not recorded: ${result.outcome.code}.`;
        const full = [message, refreshed.refreshError ? `Booking refresh failed: ${refreshed.refreshError}` : "", result.error || ""].filter(Boolean).join(" ");
        setPendingInfo(full); Alert.alert("Server outcome confirmed", full);
      } else if (result.error) {
        try { const current = await coordinator.getActive(actor); if (!isContextCurrent(actor, id, epoch)) return; setPendingPayment(current); setPendingStorageReady(true); }
        catch (error) { if (!isContextCurrent(actor, id, epoch)) return; setPendingStorageReady(false); setPendingError(error instanceof Error ? error.message : "Pending payment storage is unavailable."); return; }
        setPendingError(result.error); Alert.alert("Payment not confirmed", result.error);
      } else if (result.outcome) setPendingInfo(result.outcome.code === "REQUEST_IN_PROGRESS" ? "The server is processing this payment." : "No server request record yet. Retry uses the same saved request.");
    } catch (error) {
      if (isContextCurrent(actor, id, epoch)) {
        const message = error instanceof Error ? error.message : "Payment outcome could not be verified.";
        if (confirmed) { const full = `Server outcome ${confirmed.code} was confirmed, but local finalization failed: ${message}`; setPendingInfo(full); Alert.alert("Server outcome confirmed", full); }
        else { setPendingError(message); Alert.alert("Payment not confirmed", message); }
      }
    } finally { if (operationsRef.current.finish("payment", token) && isContextCurrent(actor, id, epoch)) setSavingPayment(false); }
  };

  const callCustomer = async () => {
    const phone = String(customer?.phone || "")
      .replace(/[^0-9+]/g, "")
      .trim();
    if (!phone) return;

    const url = `tel:${phone}`;
    if (await Linking.canOpenURL(url)) {
      await Linking.openURL(url);
    }
  };

  const emailCustomer = async () => {
    const email = String(customer?.email || "").trim();
    if (!email) return;

    const url = `mailto:${email}`;
    if (await Linking.canOpenURL(url)) {
      await Linking.openURL(url);
    }
  };

  const openMaps = async () => {
    const address = addressText(booking);
    if (!address) return;

    const url = `http://maps.apple.com/?q=${encodeURIComponent(address)}`;
    if (await Linking.canOpenURL(url)) {
      await Linking.openURL(url);
    }
  };

  const setArchived = async (archived: boolean) => {
    if (savingArchive) return;

    if (!archived && !booking.archived_at) return;
    if (archived && booking.archived_at) return;

    if (
      archived &&
      String(booking.status || "").toLowerCase() === "cancelled"
    ) {
      Alert.alert(
        "Cannot archive",
        "Cancelled bookings must be handled through the existing cancellation workflow.",
      );
      return;
    }

    setSavingArchive(true);

    const result = await setBookingArchivedFromMobile({
      bookingId: booking.id,
      archived,
      archiveReason: "Archived from mobile Admin",
    });

    if (!result.success) {
      setSavingArchive(false);
      Alert.alert(
        archived ? "Booking not archived" : "Booking not restored",
        result.error || "Could not update booking archive state.",
      );
      return;
    }

    const nextBooking: MobileAdminBooking = {
      ...booking,
      archived_at: result.data.archivedAt,
    };

    onBookingChanged(nextBooking);
    setSavingArchive(false);

    Alert.alert(
      archived ? "Booking archived" : "Booking restored",
      archived
        ? "The booking was moved to Archive."
        : "The booking was restored to the active booking list.",
    );
  };

  const confirmArchiveChange = () => {
    if (booking.archived_at) {
      Alert.alert(
        "Restore booking?",
        `${bookingLabel(booking)} will return to the active booking list.`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Restore",
            onPress: () => void setArchived(false),
          },
        ],
      );
      return;
    }

    Alert.alert(
      "Archive booking?",
      "Archiving does not cancel the booking and does not change inventory or route stops.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Archive",
          style: "destructive",
          onPress: () => void setArchived(true),
        },
      ],
    );
  };

  const cancelBooking = async () => {
    if (savingCancel) return;

    setSavingCancel(true);

    const result = await cancelBookingFromMobile(
      booking.id,
      cancellationReason,
    );

    if (!result.success || !result.data) {
      setSavingCancel(false);
      Alert.alert(
        "Booking not cancelled",
        result.error || "Could not cancel booking.",
      );
      return;
    }

    const now = new Date().toISOString();
    const nextBooking: MobileAdminBooking = {
      ...booking,
      status: "cancelled",
      archived_at: null,
      cancellation_reason: cancellationReason || null,
      cancelled_at: now,
    };

    onBookingChanged(nextBooking);
    setSavingCancel(false);

    Alert.alert(
      result.data.alreadyCancelled
        ? "Already cancelled"
        : "Booking cancelled",
      result.data.alreadyCancelled
        ? "This booking was already cancelled."
        : "Inventory reservations were released and active route stops were cancelled.",
    );
  };

  const confirmCancel = () => {
    const status = String(booking.status || "").toLowerCase();

    if (status === "cancelled") {
      Alert.alert("Booking cancelled", "This booking is already cancelled.");
      return;
    }

    if (status === "closed") {
      Alert.alert(
        "Cannot cancel",
        "Closed booking must be reopened in Admin before it can be cancelled.",
      );
      return;
    }

    Alert.alert(
      "Cancel booking?",
      "This releases inventory reservations and cancels active delivery/pickup route stops. This is not the same as Archive.",
      [
        { text: "Keep booking", style: "cancel" },
        {
          text: "Cancel booking",
          style: "destructive",
          onPress: () => void cancelBooking(),
        },
      ],
    );
  };

  return (
    <Modal
      visible
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.modalBackdrop}>
        <Pressable style={styles.modalDismissArea} onPress={onClose} />

        <View style={styles.sheet}>
          <View style={styles.sheetHandle} />

          <View style={styles.sheetHeader}>
            <View style={styles.sheetHeaderCopy}>
              <Text style={styles.sheetEyebrow}>BOOKING DETAILS</Text>
              <Text style={styles.sheetTitle}>{customer?.full_name || "Customer"}</Text>
              <Text style={styles.sheetSubtitle}>{bookingLabel(booking)}</Text>
            </View>

            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeButton,
                pressed ? styles.pressed : null,
              ]}
            >
              <Text style={styles.closeButtonText}>Close</Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.sheetScroll}
            contentContainerStyle={styles.sheetContent}
            showsVerticalScrollIndicator={false}
          >
            <View style={[styles.detailHero, booking.markerColor ? { borderLeftWidth: 5, borderLeftColor: booking.markerColor } : null]}>
              <View style={styles.detailHeroTop}>
                <StatusBadge status={String(booking.status || "").toLowerCase()} />
                <Text style={styles.detailHeroTotal}>{money(booking.total_amount)}</Text>
              </View>
              <Text style={styles.detailDate}>{formatDate(booking.event_date)}</Text>
              <Text style={styles.detailTime}>
                {formatTime(booking.event_start_time)} – {formatTime(booking.event_end_time)}
              </Text>
              <Text style={styles.detailAddress}>
                {addressText(booking) || "Address not available"}
              </Text>
              <MobileBookingMarkerIcons icons={booking.markerIcons} size={28} />
            </View>

            <Text style={styles.detailSectionTitle}>Customer</Text>
            <View style={styles.detailCard}>
              <DetailRow label="Name" value={customer?.full_name || "—"} />
              <View style={styles.detailDivider} />
              <DetailRow label="Phone" value={customer?.phone || "—"} />
              <View style={styles.detailDivider} />
              <DetailRow label="Email" value={customer?.email || "—"} />
            </View>

            <View style={styles.contactButtons}>
              <Pressable
                disabled={!addressText(booking)}
                onPress={() => void openMaps()}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  !addressText(booking) ? styles.disabledButton : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.secondaryButtonText}>Maps</Text>
              </Pressable>

              <Pressable
                disabled={!customer?.phone}
                onPress={() => void callCustomer()}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  !customer?.phone ? styles.disabledButton : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.secondaryButtonText}>Call</Text>
              </Pressable>

              <Pressable
                disabled={!customer?.email}
                onPress={() => void emailCustomer()}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  !customer?.email ? styles.disabledButton : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.secondaryButtonText}>Email</Text>
              </Pressable>
            </View>

            <Text style={styles.detailSectionTitle}>Products</Text>
            <View style={styles.detailCard}>
              {(booking.booking_items || []).length > 0 ? (
                (booking.booking_items || []).map((item, index) => {
                  const product = firstRelation(item.products);
                  return (
                    <View key={item.id || `${product?.id || "item"}-${index}`}>
                      {index > 0 ? <View style={styles.detailDivider} /> : null}
                      <View style={styles.productDetailRow}>
                        <View style={styles.productDetailCopy}>
                          <Text style={styles.productDetailName}>
                            {product?.name || "Product"}
                          </Text>
                          <Text style={styles.productDetailMeta}>
                            Qty {Math.max(1, Number(item.quantity || 1))}
                          </Text>
                        </View>
                        <Text style={styles.productDetailPrice}>
                          {money(item.subtotal || item.unit_price || 0)}
                        </Text>
                      </View>
                      <MobileOperationalOptionDetails details={optionDetails.filter(detail => Boolean(detail.bookingItemId) && detail.bookingItemId === item.id)} />
                    </View>
                  );
                })
              ) : (
                <Text style={styles.emptyProducts}>No products recorded.</Text>
              )}
              <MobileOperationalOptionDetails details={unlinkedOptions} />
              {currentOptionState?.unavailable ? <Text style={styles.emptyProducts}>Some option details are unavailable.</Text> : null}
              {optionDetailsAllowed && actorId && !currentOptionState ? <Text style={styles.emptyProducts}>Loading option details...</Text> : null}
            </View>

            {canViewFinancials ? (
              <>
            <Text style={styles.detailSectionTitle}>Payment</Text>
            <View style={styles.detailCard}>
              <DetailRow label="Subtotal" value={money(booking.subtotal)} />
              <View style={styles.detailDivider} />
              <View style={styles.productDetailRow}>
                <Text style={styles.detailRowLabel}>Discount</Text>

                <View style={styles.balanceCopy}>
                  <Text style={styles.detailRowValue}>
                    -{money(booking.discount_amount)}
                  </Text>

                  {canEditBooking && !discountEditorOpen ? (
                    <Pressable
                      disabled={savingDiscount}
                      onPress={() => void openDiscountEditor()}
                      style={({ pressed }) => [
                        styles.mobilePaymentRetryButton,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <Text style={styles.mobilePaymentRetryButtonText}>
                        EDIT
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {discountEditorOpen ? (
                <View style={styles.mobilePaymentEditor}>
                  <Text style={styles.mobilePaymentEditorTitle}>
                    Edit discount
                  </Text>

                  <Text style={styles.mobilePaymentHint}>
                    Subtotal {money(booking.subtotal)}
                  </Text>

                  <View style={styles.mobilePaymentField}>
                    <Text style={styles.mobilePaymentLabel}>
                      DISCOUNT AMOUNT
                    </Text>

                    <TextInput
                      value={discountAmount}
                      onChangeText={setDiscountAmount}
                      keyboardType="decimal-pad"
                      placeholder="0.00"
                      placeholderTextColor="#9c9184"
                      style={styles.mobilePaymentInput}
                    />
                  </View>

                  {discountSettingsLoading ? (
                    <ActivityIndicator size="small" color="#23313f" />
                  ) : discountSettingsError ? (
                    <View style={styles.mobilePaymentErrorBox}>
                      <Text style={styles.mobilePaymentErrorText}>
                        {discountSettingsError}
                      </Text>

                      <Pressable
                        onPress={() => {
                          setDiscountSettings(null);
                          void openDiscountEditor();
                        }}
                        style={({ pressed }) => [
                          styles.mobilePaymentRetryButton,
                          pressed ? styles.pressed : null,
                        ]}
                      >
                        <Text style={styles.mobilePaymentRetryButtonText}>
                          RETRY
                        </Text>
                      </Pressable>
                    </View>
                  ) : discountSettings?.passwordEnabled &&
                    Number(discountAmount || 0).toFixed(2) !==
                      Number(booking.discount_amount || 0).toFixed(2) ? (
                    <View style={styles.mobilePaymentField}>
                      <Text style={styles.mobilePaymentLabel}>
                        AUTHORIZATION PASSWORD
                      </Text>

                      <TextInput
                        value={discountPassword}
                        onChangeText={setDiscountPassword}
                        secureTextEntry
                        placeholder={
                          discountSettings.passwordHint || "Enter password"
                        }
                        placeholderTextColor="#9c9184"
                        style={styles.mobilePaymentInput}
                      />
                    </View>
                  ) : null}

                  <View style={styles.mobilePaymentActions}>
                    <Pressable
                      disabled={savingDiscount}
                      onPress={() => {
                        setDiscountEditorOpen(false);
                        setDiscountAmount(
                          Number(booking.discount_amount || 0).toFixed(2),
                        );
                        setDiscountPassword("");
                      }}
                      style={({ pressed }) => [
                        styles.mobilePaymentSecondaryButton,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <Text style={styles.mobilePaymentSecondaryButtonText}>
                        CANCEL
                      </Text>
                    </Pressable>

                    <Pressable
                      disabled={
                        savingDiscount ||
                        discountSettingsLoading ||
                        Boolean(discountSettingsError) ||
                        Number(discountAmount || 0).toFixed(2) ===
                          Number(booking.discount_amount || 0).toFixed(2)
                      }
                      onPress={() => void submitDiscount()}
                      style={({ pressed }) => [
                        styles.mobilePaymentSaveButton,
                        savingDiscount ||
                        discountSettingsLoading ||
                        Boolean(discountSettingsError) ||
                        Number(discountAmount || 0).toFixed(2) ===
                          Number(booking.discount_amount || 0).toFixed(2)
                          ? styles.disabledButton
                          : null,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      {savingDiscount ? (
                        <ActivityIndicator size="small" color="#ffffff" />
                      ) : (
                        <Text style={styles.mobilePaymentSaveButtonText}>
                          SAVE DISCOUNT
                        </Text>
                      )}
                    </Pressable>
                  </View>
                </View>
              ) : null}

              <View style={styles.detailDivider} />
              <DetailRow label="Delivery" value={money(booking.delivery_fee)} />
              <View style={styles.detailDivider} />
              <DetailRow label="Tax" value={money(booking.tax_amount)} />
              <View style={styles.detailDivider} />
              <DetailRow label="Total" value={financialSnapshot ? money(financialSnapshot.totalAmount) : "Unavailable"} strong />
              <View style={styles.detailDivider} />
              <DetailRow
                label="Balance due"
                value={financialSnapshot ? money(financialSnapshot.balanceDue) : "Unavailable"}
                strong
                danger={financialSnapshot !== null && financialSnapshot.balanceDue > 0}
              />
              <View style={styles.detailDivider} />
              <DetailRow
                label="Paid"
                value={financialSnapshot ? money(financialSnapshot.amountPaid) : "Unavailable"}
                strong
              />
              {!financialSnapshot && actorId && canCreatePayments ? (
                <Pressable onPress={() => {
                  const actor = actorId, epoch = operationsRef.current.epoch;
                  void refreshFinancialSnapshot(actor, epoch).then(() => {
                    if (isContextCurrent(actor, booking.id, epoch)) setPendingError("");
                  }).catch(error => {
                    if (isContextCurrent(actor, booking.id, epoch)) setPendingError(error instanceof Error ? error.message : "Could not refresh financial state.");
                  });
                }} style={styles.mobilePaymentRetryButton}>
                  <Text style={styles.mobilePaymentRetryButtonText}>REFRESH FINANCIALS</Text>
                </Pressable>
              ) : null}

              {canCreatePayments && pendingError ? (
                <View style={styles.mobilePaymentErrorBox}>
                  <Text style={styles.mobilePaymentErrorText}>{pendingError}</Text>
                  {!pendingStorageReady && actorId ? <Pressable onPress={() => void verifyPendingStorage()} style={styles.mobilePaymentRetryButton}><Text style={styles.mobilePaymentRetryButtonText}>VERIFY PAYMENT STORAGE</Text></Pressable> : null}
                </View>
              ) : null}
              {canCreatePayments && pendingInfo ? <Text style={styles.mobilePaymentHint}>{pendingInfo}</Text> : null}
              {canCreatePayments && pendingPayment ? (
                <View style={styles.mobilePaymentEditor}>
                  <Text style={styles.mobilePaymentEditorTitle}>Payment needs confirmation</Text>
                  {pendingPayment.bookingId === booking.id ? <>
                    <Text style={styles.mobilePaymentHint}>{money(pendingPayment.payload.amount)} · {titleCase(pendingPayment.payload.method)} · request {pendingPayment.payload.requestId.slice(0, 8)}</Text>
                    <View style={styles.mobilePaymentActions}>
                      <Pressable disabled={pendingBusy || savingPayment || !pendingStorageReady} onPress={() => void applyPendingOperation("retry", pendingPayment, true)} style={styles.mobilePaymentSaveButton}><Text style={styles.mobilePaymentSaveButtonText}>RETRY / CONFIRM</Text></Pressable>
                      <Pressable disabled={pendingBusy || savingPayment || !pendingStorageReady} onPress={() => checkPendingStatus()} style={styles.mobilePaymentSecondaryButton}><Text style={styles.mobilePaymentSecondaryButtonText}>CHECK STATUS</Text></Pressable>
                      <Pressable disabled={pendingBusy || savingPayment || !pendingStorageReady} onPress={() => confirmPendingCancellation(pendingPayment)} style={styles.mobilePaymentSecondaryButton}><Text style={styles.mobilePaymentSecondaryButtonText}>CANCEL REQUEST</Text></Pressable>
                    </View>
                    <Text style={styles.mobilePaymentHint}>Retry uses the same saved request. Cancelling does not refund money already received.</Text>
                  </> : <Text style={styles.mobilePaymentHint}>Resolve the pending request for booking {pendingPayment.bookingId} before making another payment.</Text>}
                </View>
              ) : null}

              {canViewPayments && financialSnapshot && financialSnapshot.balanceDue > 0 && !pendingPayment && pendingStorageReady ? (
                <>
                  <View style={styles.detailDivider} />

                  <Pressable
                    disabled={savingPayment || pendingBusy || !canCreatePayments}
                    onPress={() => void openPaymentEditor()}
                    style={({ pressed }) => [
                      styles.mobilePaymentPrimaryButton,
                      savingPayment || !canCreatePayments ? styles.disabledButton : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    {savingPayment ? (
                      <ActivityIndicator size="small" color="#ffffff" />
                    ) : (
                      <Text style={styles.mobilePaymentPrimaryButtonText}>
                        PAY REMAINING BALANCE
                      </Text>
                    )}
                  </Pressable>

                  {canCreatePayments && paymentEditorOpen ? (
                    <View style={styles.mobilePaymentEditor}>
                      <Text style={styles.mobilePaymentEditorTitle}>
                        Add payment
                      </Text>
                      <Text style={styles.mobilePaymentHint}>
                        Balance due {money(financialSnapshot.balanceDue)}
                      </Text>

                      <View style={styles.mobilePaymentField}>
                        <Text style={styles.mobilePaymentLabel}>AMOUNT</Text>
                        <TextInput
                          value={paymentAmount}
                          onChangeText={setPaymentAmount}
                          keyboardType="decimal-pad"
                          placeholder="0.00"
                          placeholderTextColor="#9c9184"
                          style={styles.mobilePaymentInput}
                        />
                      </View>

                      <View style={styles.mobilePaymentField}>
                        <Text style={styles.mobilePaymentLabel}>
                          PAYMENT METHOD
                        </Text>

                        {paymentSettingsLoading ? (
                          <ActivityIndicator size="small" color="#23313f" />
                        ) : paymentSettingsError ? (
                          <View style={styles.mobilePaymentErrorBox}>
                            <Text style={styles.mobilePaymentErrorText}>
                              {paymentSettingsError}
                            </Text>
                            <Pressable
                              onPress={() => {
                                setPaymentSettings(null);
                                void openPaymentEditor();
                              }}
                              style={({ pressed }) => [
                                styles.mobilePaymentRetryButton,
                                pressed ? styles.pressed : null,
                              ]}
                            >
                              <Text style={styles.mobilePaymentRetryButtonText}>
                                RETRY
                              </Text>
                            </Pressable>
                          </View>
                        ) : (
                          <View style={styles.mobilePaymentMethodWrap}>
                            {(paymentSettings?.paymentMethods || []).map(
                              (method) => {
                                const selected =
                                  paymentMethod === method.method;

                                return (
                                  <Pressable
                                    key={method.method}
                                    onPress={() =>
                                      setPaymentMethod(method.method)
                                    }
                                    style={({ pressed }) => [
                                      styles.mobilePaymentMethodChip,
                                      selected
                                        ? styles.mobilePaymentMethodChipSelected
                                        : null,
                                      pressed ? styles.pressed : null,
                                    ]}
                                  >
                                    <Text
                                      style={[
                                        styles.mobilePaymentMethodChipText,
                                        selected
                                          ? styles.mobilePaymentMethodChipTextSelected
                                          : null,
                                      ]}
                                    >
                                      {method.displayName}
                                    </Text>
                                  </Pressable>
                                );
                              },
                            )}
                          </View>
                        )}
                      </View>

                      <View style={styles.mobilePaymentField}>
                        <Text style={styles.mobilePaymentLabel}>NOTE</Text>
                        <TextInput
                          value={paymentNote}
                          onChangeText={setPaymentNote}
                          placeholder="Optional payment note"
                          placeholderTextColor="#9c9184"
                          style={styles.mobilePaymentInput}
                        />
                      </View>

                      <View style={styles.mobilePaymentActions}>
                        <Pressable
                          disabled={savingPayment}
                          onPress={() => setPaymentEditorOpen(false)}
                          style={({ pressed }) => [
                            styles.mobilePaymentSecondaryButton,
                            pressed ? styles.pressed : null,
                          ]}
                        >
                          <Text style={styles.mobilePaymentSecondaryButtonText}>
                            CANCEL
                          </Text>
                        </Pressable>

                        <Pressable
                          disabled={
                            savingPayment ||
                            paymentSettingsLoading ||
                            Boolean(paymentSettingsError) ||
                            !paymentMethod
                          }
                          onPress={() => void submitPayment()}
                          style={({ pressed }) => [
                            styles.mobilePaymentSaveButton,
                            savingPayment ||
                            paymentSettingsLoading ||
                            Boolean(paymentSettingsError) ||
                            !paymentMethod
                              ? styles.disabledButton
                              : null,
                            pressed ? styles.pressed : null,
                          ]}
                        >
                          {savingPayment ? (
                            <ActivityIndicator
                              size="small"
                              color="#ffffff"
                            />
                          ) : (
                            <Text style={styles.mobilePaymentSaveButtonText}>
                              {paymentMethod === "stripe"
                                ? "OPEN STRIPE"
                                : "RECORD PAYMENT"}
                            </Text>
                          )}
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </>
              ) : null}

              {canViewPayments && paymentsError ? (
                <>
                  <View style={styles.detailDivider} />
                  <Text style={styles.notesText}>Payment history unavailable: {paymentsError}</Text>
                </>
              ) : null}

              {canViewPayments && !paymentsLoading && !paymentsError && payments.length === 0 ? (
                <>
                  <View style={styles.detailDivider} />
                  <Text style={styles.notesText}>No payment records yet.</Text>
                </>
              ) : null}

              {canViewPayments && !paymentsLoading && !paymentsError && payments.length > 0 ? (
                <>
                  <View style={styles.detailDivider} />
                  <Text style={styles.detailSectionTitle}>Payment history</Text>
                  {payments.map((payment) => (
                    <View key={payment.id}>
                      <View style={styles.detailDivider} />
                      <DetailRow
                        label={`${titleCase(payment.method)} · ${titleCase(payment.status)}\n${formatDateTime(payment.paid_at || payment.created_at)}`}
                        value={money(payment.amount)}
                      />
                    </View>
                  ))}
                </>
              ) : null}
            </View>
              </>
            ) : null}

            {canEditBooking ? (
              <>
            <Text style={styles.detailSectionTitle}>Booking actions</Text>
            <View style={styles.actionCard}>
              <Text style={styles.actionCardTitle}>
                {booking.archived_at ? "Archived booking" : "Archive"}
              </Text>
              <Text style={styles.actionCardText}>
                {booking.archived_at
                  ? "Restore this booking to the active booking list."
                  : "Archive only hides the booking from active lists. It does not cancel the event, release inventory or change route stops."}
              </Text>

              <Pressable
                disabled={savingArchive}
                onPress={confirmArchiveChange}
                style={({ pressed }) => [
                  booking.archived_at
                    ? styles.restoreButton
                    : styles.archiveButton,
                  savingArchive ? styles.disabledButton : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                {savingArchive ? (
                  <ActivityIndicator
                    size="small"
                    color={booking.archived_at ? "#23313f" : "#ffffff"}
                  />
                ) : (
                  <Text
                    style={
                      booking.archived_at
                        ? styles.restoreButtonText
                        : styles.archiveButtonText
                    }
                  >
                    {booking.archived_at
                      ? "RESTORE FROM ARCHIVE"
                      : "ARCHIVE BOOKING"}
                  </Text>
                )}
              </Pressable>
            </View>

            {canCancelBooking ? (
            <View style={styles.cancelCard}>
              <Text style={styles.cancelCardTitle}>Cancel booking</Text>
              <Text style={styles.cancelCardText}>
                Cancellation releases reserved inventory and cancels active
                delivery/pickup stops. Use Archive only when you want to hide a
                booking without changing operations.
              </Text>

              {String(booking.status || "").toLowerCase() === "cancelled" ? (
                <View style={styles.cancelledNotice}>
                  <Text style={styles.cancelledNoticeTitle}>CANCELLED</Text>
                  {booking.cancellation_reason ? (
                    <Text style={styles.cancelledNoticeText}>
                      {booking.cancellation_reason}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <>
                  <TextInput
                    value={cancellationReason}
                    onChangeText={setCancellationReason}
                    placeholder="Cancellation reason (optional)"
                    placeholderTextColor="#9c9184"
                    style={styles.cancelInput}
                    multiline
                    maxLength={500}
                  />

                  <Pressable
                    disabled={savingCancel}
                    onPress={confirmCancel}
                    style={({ pressed }) => [
                      styles.cancelButton,
                      savingCancel ? styles.disabledButton : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    {savingCancel ? (
                      <ActivityIndicator size="small" color="#ffffff" />
                    ) : (
                      <Text style={styles.cancelButtonText}>
                        CANCEL BOOKING
                      </Text>
                    )}
                  </Pressable>
                </>
              )}
            </View>
            ) : null}
              </>
            ) : null}

            {canViewInternalNotes && booking.internal_notes ? (
              <>
                <Text style={styles.detailSectionTitle}>Internal notes</Text>
                <View style={styles.notesCard}>
                  <Text style={styles.notesText}>{booking.internal_notes.replace(/\s*\[marker_color:\s*#[0-9a-fA-F]{6}\s*\]\s*/gi, " ").replace(/\s{2,}/g, " ").trim()}</Text>
                </View>
              </>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function DetailRow({
  label,
  value,
  strong = false,
  danger = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
  danger?: boolean;
}) {
  return (
    <View style={styles.detailRow}>
      <Text style={[styles.detailRowLabel, strong ? styles.detailRowStrong : null]}>
        {label}
      </Text>
      <Text
        style={[
          styles.detailRowValue,
          strong ? styles.detailRowStrong : null,
          danger ? styles.detailRowDanger : null,
        ]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f5f1e8" },
  content: { paddingHorizontal: 18, paddingTop: 62, paddingBottom: 120 },
  headerRow: { alignItems: "flex-start", flexDirection: "row", gap: 12 },
  headerCopy: { flex: 1 },
  eyebrow: { color: "#b88645", fontSize: 10, fontWeight: "900", letterSpacing: 1.5 },
  title: { color: "#23313f", fontSize: 31, fontWeight: "900", marginTop: 5 },
  subtitle: { color: "#81766a", fontSize: 12, lineHeight: 17, marginTop: 4 },
  countBadge: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 16, minWidth: 62, paddingHorizontal: 10, paddingVertical: 9 },
  countBadgeValue: { color: "#23313f", fontSize: 17, fontWeight: "900" },
  countBadgeLabel: { color: "#9a8d7e", fontSize: 8, fontWeight: "800", marginTop: 1, textTransform: "uppercase" },
  summaryCard: { alignItems: "center", backgroundColor: "#23313f", borderRadius: 20, flexDirection: "row", justifyContent: "space-between", marginTop: 20, padding: 16 },
  summaryLabel: { color: "#f0c987", fontSize: 9, fontWeight: "900", letterSpacing: 1.2 },
  summaryValue: { color: "#ffffff", fontSize: 22, fontWeight: "900", marginTop: 3 },
  summaryMeta: { color: "rgba(255,255,255,0.62)", fontSize: 10, fontWeight: "800" },
  searchBox: { alignItems: "center", backgroundColor: "#ffffff", borderColor: "#e0d8cc", borderRadius: 16, borderWidth: 1, flexDirection: "row", marginTop: 14, minHeight: 50, paddingHorizontal: 13 },
  searchIcon: { color: "#81766a", fontSize: 20, marginRight: 8 },
  searchInput: { color: "#23313f", flex: 1, fontSize: 13, minHeight: 48, paddingVertical: 0 },
  clearButton: { alignItems: "center", backgroundColor: "#eee8df", borderRadius: 999, height: 28, justifyContent: "center", marginLeft: 8, width: 28 },
  clearButtonText: { color: "#6c6258", fontSize: 20, fontWeight: "700", lineHeight: 22 },
  filters: { gap: 8, paddingRight: 18, paddingTop: 12 },
  filterChip: { alignItems: "center", backgroundColor: "#ffffff", borderColor: "#ddd4c8", borderRadius: 999, borderWidth: 1, justifyContent: "center", minHeight: 38, paddingHorizontal: 16 },
  filterChipSelected: { backgroundColor: "#23313f", borderColor: "#23313f" },
  filterChipText: { color: "#6c6258", fontSize: 11, fontWeight: "900" },
  filterChipTextSelected: { color: "#ffffff" },
  list: { marginTop: 14 },
  bookingRow: { alignItems: "center", backgroundColor: "#ffffff", borderColor: "#e4ddd2", borderRadius: 19, borderWidth: 1, flexDirection: "row", marginBottom: 10, minHeight: 118, padding: 11 },
  thumbnail: { backgroundColor: "#ebe5dc", borderRadius: 13, height: 62, width: 62 },
  thumbnailPlaceholder: { alignItems: "center", backgroundColor: "#23313f", borderRadius: 13, height: 62, justifyContent: "center", width: 62 },
  thumbnailPlaceholderText: { color: "#f0c987", fontSize: 15, fontWeight: "900" },
  bookingCopy: { flex: 1, marginLeft: 11, minWidth: 0 },
  bookingTopRow: { alignItems: "center", flexDirection: "row", gap: 6 },
  bookingNumber: { color: "#23313f", fontSize: 11, fontWeight: "900" },
  statusBadge: { backgroundColor: "#eee8df", borderRadius: 999, flexShrink: 1, paddingHorizontal: 8, paddingVertical: 4 },
  statusBadgePositive: { backgroundColor: "#e1f3e8" },
  statusBadgeDestructive: { backgroundColor: "#fde7e5" },
  statusBadgeText: { color: "#81766a", fontSize: 7, fontWeight: "900" },
  statusBadgeTextPositive: { color: "#35745a" },
  statusBadgeTextDestructive: { color: "#9d3f39" },
  productTitle: { color: "#23313f", fontSize: 13, fontWeight: "900", marginTop: 5 },
  customerText: { color: "#6c6258", fontSize: 10, fontWeight: "700", marginTop: 2 },
  addressText: { color: "#9a8d7e", fontSize: 9, marginTop: 2 },
  bookingFooter: { alignItems: "flex-end", flexDirection: "row", justifyContent: "space-between", marginTop: 7 },
  eventDate: { color: "#23313f", fontSize: 9, fontWeight: "900" },
  eventTime: { color: "#81766a", fontSize: 8, fontWeight: "700", marginTop: 1 },
  balanceCopy: { alignItems: "flex-end", marginLeft: 8 },
  totalText: { color: "#23313f", fontSize: 10, fontWeight: "900" },
  balanceText: { color: "#c64d42", fontSize: 8, fontWeight: "900", marginTop: 1 },
  paidText: { color: "#5f735c", fontSize: 8, fontWeight: "900", marginTop: 1 },
  chevron: { color: "#b88645", fontSize: 24, fontWeight: "700", marginLeft: 5 },
  loadingCard: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 20, justifyContent: "center", marginTop: 16, minHeight: 150 },
  loadingText: { color: "#81766a", fontSize: 11, fontWeight: "700", marginTop: 8 },
  errorCard: { backgroundColor: "#fff1f0", borderRadius: 20, marginTop: 16, padding: 17 },
  errorTitle: { color: "#8c2e2a", fontSize: 16, fontWeight: "900" },
  errorText: { color: "#7a4844", fontSize: 12, lineHeight: 18, marginTop: 5 },
  retryButton: { alignItems: "center", alignSelf: "flex-start", backgroundColor: "#23313f", borderRadius: 13, justifyContent: "center", marginTop: 12, minHeight: 40, paddingHorizontal: 17 },
  retryText: { color: "#ffffff", fontSize: 12, fontWeight: "900" },
  emptyCard: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 20, marginTop: 16, paddingHorizontal: 18, paddingVertical: 36 },
  emptyTitle: { color: "#23313f", fontSize: 17, fontWeight: "900" },
  emptyText: { color: "#81766a", fontSize: 11, marginTop: 4 },
  pressed: { opacity: 0.68 },
  modalBackdrop: { backgroundColor: "rgba(20,27,34,0.48)", flex: 1, justifyContent: "flex-end" },
  modalDismissArea: { flex: 1 },
  sheet: { backgroundColor: "#f5f1e8", borderTopLeftRadius: 28, borderTopRightRadius: 28, maxHeight: "90%", minHeight: "70%", overflow: "hidden" },
  sheetHandle: { alignSelf: "center", backgroundColor: "#c7bfb4", borderRadius: 999, height: 5, marginTop: 9, width: 42 },
  sheetHeader: { alignItems: "center", borderBottomColor: "#dfd8ce", borderBottomWidth: 1, flexDirection: "row", justifyContent: "space-between", paddingBottom: 14, paddingHorizontal: 18, paddingTop: 12 },
  sheetHeaderCopy: { flex: 1, minWidth: 0 },
  sheetEyebrow: { color: "#b88645", fontSize: 8, fontWeight: "900", letterSpacing: 1.2 },
  sheetTitle: { color: "#23313f", fontSize: 21, fontWeight: "900", marginTop: 3 },
  sheetSubtitle: { color: "#81766a", fontSize: 10, fontWeight: "800", marginTop: 2 },
  closeButton: { alignItems: "center", borderColor: "#d1c8bb", borderRadius: 12, borderWidth: 1, justifyContent: "center", marginLeft: 12, minHeight: 38, paddingHorizontal: 13 },
  closeButtonText: { color: "#23313f", fontSize: 11, fontWeight: "900" },
  sheetScroll: { flexGrow: 0 },
  sheetContent: { paddingBottom: 36, paddingHorizontal: 18, paddingTop: 14 },
  detailHero: { backgroundColor: "#23313f", borderRadius: 21, padding: 16 },
  detailHeroTop: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  detailHeroTotal: { color: "#ffffff", fontSize: 18, fontWeight: "900" },
  detailDate: { color: "#f0c987", fontSize: 16, fontWeight: "900", marginTop: 14 },
  detailTime: { color: "#ffffff", fontSize: 13, fontWeight: "800", marginTop: 3 },
  detailAddress: { color: "rgba(255,255,255,0.72)", fontSize: 11, lineHeight: 16, marginTop: 7 },
  detailSectionTitle: { color: "#23313f", fontSize: 16, fontWeight: "900", marginBottom: 8, marginTop: 20 },
  detailCard: { backgroundColor: "#ffffff", borderRadius: 18, paddingHorizontal: 14 },
  detailRow: { alignItems: "center", flexDirection: "row", gap: 16, justifyContent: "space-between", minHeight: 48 },
  detailRowLabel: { color: "#81766a", flex: 1, fontSize: 11, fontWeight: "700" },
  detailRowValue: { color: "#23313f", flex: 1.3, fontSize: 11, fontWeight: "800", textAlign: "right" },
  detailRowStrong: { fontWeight: "900" },
  detailRowDanger: { color: "#c64d42" },
  detailDivider: { backgroundColor: "#ece6dd", height: 1 },
  contactButtons: { flexDirection: "row", gap: 9, marginTop: 10 },
  secondaryButton: { alignItems: "center", backgroundColor: "#ffffff", borderColor: "#d1c8bb", borderRadius: 14, borderWidth: 1, flex: 1, justifyContent: "center", minHeight: 44 },
  secondaryButtonText: { color: "#23313f", fontSize: 12, fontWeight: "900" },
  disabledButton: { opacity: 0.4 },
  productDetailRow: { alignItems: "center", flexDirection: "row", justifyContent: "space-between", minHeight: 58, paddingVertical: 7 },
  productDetailCopy: { flex: 1, minWidth: 0 },
  productDetailName: { color: "#23313f", fontSize: 12, fontWeight: "900" },
  productDetailMeta: { color: "#81766a", fontSize: 9, fontWeight: "700", marginTop: 2 },
  productDetailPrice: { color: "#23313f", fontSize: 11, fontWeight: "900", marginLeft: 12 },
  emptyProducts: { color: "#81766a", fontSize: 11, paddingVertical: 16, textAlign: "center" },
  actionCard: {
    backgroundColor: "#ffffff",
    borderRadius: 18,
    padding: 14,
  },
  actionCardTitle: {
    color: "#23313f",
    fontSize: 13,
    fontWeight: "900",
  },
  actionCardText: {
    color: "#81766a",
    fontSize: 10,
    lineHeight: 15,
    marginTop: 4,
  },
  archiveButton: {
    alignItems: "center",
    backgroundColor: "#8c2e2a",
    borderRadius: 13,
    justifyContent: "center",
    marginTop: 12,
    minHeight: 44,
  },
  archiveButtonText: {
    color: "#ffffff",
    fontSize: 9,
    fontWeight: "900",
    letterSpacing: 0.4,
  },
  restoreButton: {
    alignItems: "center",
    borderColor: "#cbbfaf",
    borderRadius: 13,
    borderWidth: 1,
    justifyContent: "center",
    marginTop: 12,
    minHeight: 44,
  },
  restoreButtonText: {
    color: "#23313f",
    fontSize: 9,
    fontWeight: "900",
    letterSpacing: 0.4,
  },
  cancelCard: {
    backgroundColor: "#fff1f0",
    borderColor: "#e4c1bd",
    borderWidth: 1,
    borderRadius: 18,
    padding: 14,
    marginTop: 10,
  },
  cancelCardTitle: {
    color: "#8c2e2a",
    fontSize: 13,
    fontWeight: "900",
  },
  cancelCardText: {
    color: "#6c6258",
    fontSize: 10,
    lineHeight: 15,
    marginTop: 4,
  },
  cancelInput: {
    backgroundColor: "#ffffff",
    borderColor: "#e4c1bd",
    borderWidth: 1,
    borderRadius: 13,
    color: "#23313f",
    minHeight: 70,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    textAlignVertical: "top",
  },
  cancelButton: {
    alignItems: "center",
    backgroundColor: "#8c2e2a",
    borderRadius: 13,
    justifyContent: "center",
    marginTop: 10,
    minHeight: 44,
  },
  cancelButtonText: {
    color: "#ffffff",
    fontSize: 9,
    fontWeight: "900",
    letterSpacing: 0.4,
  },
  cancelledNotice: {
    backgroundColor: "#ffffff",
    borderRadius: 13,
    marginTop: 12,
    padding: 12,
  },
  cancelledNoticeTitle: {
    color: "#8c2e2a",
    fontSize: 9,
    fontWeight: "900",
  },
  cancelledNoticeText: {
    color: "#6c6258",
    fontSize: 10,
    lineHeight: 15,
    marginTop: 5,
  },
  notesCard: { backgroundColor: "#ffffff", borderRadius: 18, padding: 14 },
  notesText: { color: "#6c6258", fontSize: 11, lineHeight: 17 },
  mobilePaymentPrimaryButton: {
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: "#23313f",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
    marginTop: 4,
  },
  mobilePaymentPrimaryButtonText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 0.6,
  },
  mobilePaymentEditor: {
    marginTop: 12,
    borderRadius: 18,
    backgroundColor: "#f5f1e8",
    padding: 14,
    gap: 12,
  },
  mobilePaymentEditorTitle: {
    color: "#23313f",
    fontSize: 16,
    fontWeight: "800",
  },
  mobilePaymentHint: {
    color: "#6c6258",
    fontSize: 13,
    lineHeight: 18,
  },
  mobilePaymentField: {
    gap: 6,
  },
  mobilePaymentLabel: {
    color: "#81766a",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  mobilePaymentInput: {
    minHeight: 46,
    borderRadius: 13,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#e6dccf",
    paddingHorizontal: 12,
    color: "#23313f",
    fontSize: 14,
  },
  mobilePaymentMethodWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  mobilePaymentMethodChip: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#ddd2c4",
  },
  mobilePaymentMethodChipSelected: {
    backgroundColor: "#23313f",
    borderColor: "#23313f",
  },
  mobilePaymentMethodChipText: {
    color: "#23313f",
    fontSize: 12,
    fontWeight: "700",
  },
  mobilePaymentMethodChipTextSelected: {
    color: "#ffffff",
  },
  mobilePaymentActions: {
    flexDirection: "row",
    gap: 8,
  },
  mobilePaymentSecondaryButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 13,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#ddd2c4",
    alignItems: "center",
    justifyContent: "center",
  },
  mobilePaymentSecondaryButtonText: {
    color: "#23313f",
    fontSize: 12,
    fontWeight: "800",
  },
  mobilePaymentSaveButton: {
    flex: 1.4,
    minHeight: 46,
    borderRadius: 13,
    backgroundColor: "#b88645",
    alignItems: "center",
    justifyContent: "center",
  },
  mobilePaymentSaveButtonText: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "800",
  },
  mobilePaymentErrorBox: {
    gap: 8,
  },
  mobilePaymentErrorText: {
    color: "#8c2e2a",
    fontSize: 12,
    lineHeight: 17,
  },
  mobilePaymentRetryButton: {
    alignSelf: "flex-start",
    minHeight: 34,
    borderRadius: 10,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#ddd2c4",
  },
  mobilePaymentRetryButtonText: {
    color: "#23313f",
    fontSize: 11,
    fontWeight: "800",
  },

});
