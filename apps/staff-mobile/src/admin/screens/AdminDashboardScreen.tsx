import { useCallback, useEffect, useMemo, useState } from "react";
import DateTimePicker from "@react-native-community/datetimepicker";
import { ActivityIndicator, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";

import {
  loadAdminBookingsFromMobile,
  loadAdminDashboardFromMobile,
  loadMobileNotifications,
  type MobileAdminDashboardResult,
} from "../../lib/mobileApi";
import { loadAdminInternalConversations } from "../../features/messenger/adminMessenger";

type DashboardStats = {
  bookingsToday: number;
  deliveriesToday: number;
  pickupsToday: number;
  balanceDue: number;
  activeBookings: number;
  inventoryAvailable: number;
};

const EMPTY: DashboardStats = {
  bookingsToday: 0,
  deliveriesToday: 0,
  pickupsToday: 0,
  balanceDue: 0,
  activeBookings: 0,
  inventoryAvailable: 0,
};

function localDate() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function monthStartDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

function dateFromIso(value: string) {
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function money(value: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}

type RankedRow = {
  name: string;
  value: number;
  subtitle: string;
  ratio: number;
};

function shortDate(value: string) {
  const parsed = new Date(`${value}T00:00:00`);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(parsed);
}

function longDate(value: string) {
  const parsed = new Date(`${value}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(parsed);
}

function isWithinRange(value: string | null | undefined, from: string, to: string) {
  const date = String(value || "");
  if (!date) return false;
  return date >= from && date <= to;
}

function mapHtml(rows: Array<{ city: string; bookings: number; revenue: number }>) {
  const payload = JSON.stringify(rows.slice(0, 25)).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <style>
    html, body, #map { margin: 0; height: 100%; width: 100%; background: #f8f4ec; }
    .badge { background: #fff; padding: 6px 10px; border-radius: 999px; font-family: -apple-system, sans-serif; font-size: 12px; font-weight: 700; color: #23313f; box-shadow: 0 2px 6px rgba(0,0,0,.1); }
  </style>
</head>
<body>
  <div id="map"></div>
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <script>
    const rows = ${payload};
    const map = L.map('map', { zoomControl: true }).setView([34.05, -118.25], 8);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(map);
    const bounds = [];

    async function geocode(city) {
      const q = encodeURIComponent(city + ', California, USA');
      const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + q;
      const response = await fetch(url, { headers: { 'Accept': 'application/json' } });
      const result = await response.json();
      if (!Array.isArray(result) || !result[0]) return null;
      return [Number(result[0].lat), Number(result[0].lon)];
    }

    (async () => {
      for (const row of rows) {
        try {
          const point = await geocode(row.city);
          if (!point) continue;
          const radius = Math.max(6, Math.min(20, 6 + Math.sqrt(Number(row.bookings || 0)) * 1.6));
          const marker = L.circleMarker(point, {
            radius,
            color: '#ffffff',
            weight: 2,
            fillColor: '#f87171',
            fillOpacity: 0.9
          }).addTo(map);
          marker.bindPopup('<strong>' + row.city + '</strong><br/>' + row.bookings + ' bookings<br/>$' + Number(row.revenue || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
          bounds.push(point);
        } catch (_err) {
          // Ignore single-city geocode failures.
        }
      }

      if (bounds.length > 1) {
        map.fitBounds(bounds, { padding: [24, 24] });
      }

      const badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = rows.length + ' cities';
      badge.style.position = 'absolute';
      badge.style.left = '10px';
      badge.style.top = '10px';
      document.body.appendChild(badge);
    })();
  </script>
</body>
</html>`;
}

export function AdminDashboardScreen({
  displayName,
  grantedPermissions,
  onOpenNotifications,
  onOpenMessenger,
}: {
  displayName: string;
  grantedPermissions: string[];
  onOpenNotifications?: () => void;
  onOpenMessenger?: () => void;
}) {
  const canViewBookings = grantedPermissions.includes("bookings.view");
  const canViewFinancials = grantedPermissions.includes("bookings.view_financials");
  const canViewRoutes = grantedPermissions.includes("routes.view");
  const canViewInventory = grantedPermissions.includes("inventory.view");
  const canViewMessenger = grantedPermissions.includes("customers.view");
  const [stats, setStats] = useState(EMPTY);
  const [dashboard, setDashboard] = useState<MobileAdminDashboardResult | null>(null);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rangeBookings, setRangeBookings] = useState<any[]>([]);
  const today = useMemo(localDate, []);
  const [rangeStart, setRangeStart] = useState(monthStartDate);
  const [rangeEnd, setRangeEnd] = useState(localDate);
  const [datePickerTarget, setDatePickerTarget] = useState<"from" | "to" | null>(null);

  const load = useCallback(async () => {
    setError(null);

    const [dashboardResult, notificationsResult, bookingsResult, messengerResult] = await Promise.all([
      loadAdminDashboardFromMobile({
        range: "custom",
        from: rangeStart,
        to: rangeEnd,
      }),
      loadMobileNotifications(),
      loadAdminBookingsFromMobile(),
      canViewMessenger ? loadAdminInternalConversations().catch(() => []) : Promise.resolve([]),
    ]);

    setUnreadMessages(messengerResult.reduce(
      (sum, conversation) => sum + conversation.unreadCount,
      0,
    ));

    const filteredBookings = bookingsResult.success && bookingsResult.data
      ? ((bookingsResult.data.bookings || []) as any[]).filter((booking) =>
          isWithinRange(booking?.event_date, rangeStart, rangeEnd),
        )
      : [];

    setRangeBookings(filteredBookings);

    if (notificationsResult.success) {
      setUnreadNotifications(Math.max(0, Number(notificationsResult.data.unreadCount || 0)));
    }

    if (!dashboardResult.success || !dashboardResult.data) {
      setError(dashboardResult.error || "Could not load dashboard.");
      return;
    }

    setDashboard(dashboardResult.data);

    const bookings = filteredBookings.length > 0
      ? filteredBookings
      : ((dashboardResult.data.bookings || []) as any[]);
    const routes = (dashboardResult.data.routeStops || []) as any[];
    const inventory = (dashboardResult.data.inventoryUnits || []) as any[];
    const active = bookings.filter((booking) => {
      const status = String(booking.status || "").toLowerCase();
      return !booking.archived_at && status !== "archived" && status !== "cancelled";
    });

    const todayMetrics = dashboardResult.data.todayMetrics;
    const rangeMetrics = dashboardResult.data.rangeMetrics;

    setStats({
      bookingsToday:
        typeof todayMetrics?.bookingsToday === "number"
          ? todayMetrics.bookingsToday
          : active.filter((booking) => booking.event_date === today).length,
      deliveriesToday:
        typeof todayMetrics?.deliveriesToday === "number"
          ? todayMetrics.deliveriesToday
          : routes.filter((stop) => String(stop.stop_type).toLowerCase() === "delivery").length,
      pickupsToday:
        typeof todayMetrics?.pickupsToday === "number"
          ? todayMetrics.pickupsToday
          : routes.filter((stop) => String(stop.stop_type).toLowerCase() === "pickup").length,
      balanceDue:
        typeof rangeMetrics?.outstanding === "number"
          ? rangeMetrics.outstanding
          : active.reduce((sum, booking) => sum + Number(booking.balance_due || 0), 0),
      activeBookings:
        typeof rangeMetrics?.activeBookings === "number"
          ? rangeMetrics.activeBookings
          : active.length,
      inventoryAvailable:
        typeof rangeMetrics?.inventoryCounts?.available === "number"
          ? rangeMetrics.inventoryCounts.available
          : inventory.filter((unit) => String(unit.status).toLowerCase() === "available").length,
    });
  }, [rangeEnd, rangeStart, today, canViewMessenger]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
  }, [load]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    void load().finally(() => setRefreshing(false));
  }, [load]);

  const dailyTrend = useMemo(() => {
    if (dashboard) {
      return dashboard?.trends?.daily || [];
    }

    const rows = new Map<string, { date: string; sales: number; payments: number; bookings: number }>();
    const start = new Date(`${rangeStart}T12:00:00`);
    const end = new Date(`${rangeEnd}T12:00:00`);

    for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
      const key = localDateFromValue(cursor);
      rows.set(key, { date: key, sales: 0, payments: 0, bookings: 0 });
    }

    rangeBookings.forEach((booking) => {
      const row = rows.get(String(booking?.event_date || ""));
      if (!row) return;
      row.sales += Number(booking?.total_amount || 0);
      row.bookings += 1;
    });

    return [...rows.values()];
  }, [dashboard?.trends?.daily, rangeBookings, rangeEnd, rangeStart]);
  const maxTrend = Math.max(1, ...dailyTrend.map((row) => Math.max(row.sales, row.payments)));

  const salesByLocation = useMemo(() => {
    if (dashboard) {
      return dashboard?.locationAnalytics?.salesByLocation || [];
    }

    const cityMap = new Map<string, { city: string; bookings: number; revenue: number; tax: number }>();

    rangeBookings.forEach((booking) => {
      const city = String(booking?.setup_city || "").trim() || "Unknown city";
      const key = city.toLowerCase();
      const row = cityMap.get(key) || { city, bookings: 0, revenue: 0, tax: 0 };
      row.bookings += 1;
      row.revenue += Number(booking?.total_amount || 0);
      row.tax += Number(booking?.tax_amount || 0);
      cityMap.set(key, row);
    });

    return [...cityMap.values()].sort((a, b) => b.bookings - a.bookings || b.revenue - a.revenue);
  }, [dashboard?.locationAnalytics?.salesByLocation, rangeBookings]);

  const salesTaxByLocation = useMemo(
    () => [...salesByLocation].sort((a, b) => b.tax - a.tax || a.city.localeCompare(b.city)),
    [salesByLocation],
  );

  const products = useMemo(() => {
    if (dashboard) {
      return dashboard?.topLists?.products || [];
    }

    const map = new Map<string, { name: string; quantity: number; revenue: number }>();

    rangeBookings.forEach((booking) => {
      const items = Array.isArray(booking?.booking_items) ? booking.booking_items : [];

      items.forEach((item: any) => {
        const product = Array.isArray(item?.products) ? item.products[0] : item?.products;
        const name = String(product?.name || "Product");
        const quantity = Math.max(1, Number(item?.quantity || 1));
        const revenue = Number(item?.subtotal || Number(item?.unit_price || 0) * quantity || 0);
        const row = map.get(name) || { name, quantity: 0, revenue: 0 };
        row.quantity += quantity;
        row.revenue += revenue;
        map.set(name, row);
      });
    });

    return [...map.values()].sort((a, b) => b.revenue - a.revenue);
  }, [dashboard?.topLists?.products, rangeBookings]);

  const components = dashboard?.topLists?.components || [];
  const paymentMethods = dashboard?.topLists?.paymentMethods || [];

  const locationRows: RankedRow[] = useMemo(() => {
    const total = Math.max(1, salesByLocation.reduce((sum, row) => sum + Number(row.revenue || 0), 0));
    const max = Math.max(1, ...salesByLocation.map((row) => Number(row.revenue || 0)));
    return salesByLocation.slice(0, 8).map((row) => ({
      name: row.city,
      value: Number(row.revenue || 0),
      subtitle: `${Number(row.bookings || 0)} bookings · ${((Number(row.revenue || 0) / total) * 100).toFixed(1)}% of sales`,
      ratio: Number(row.revenue || 0) / max,
    }));
  }, [dashboard?.rangeMetrics?.gross, salesByLocation]);

  const taxRows: RankedRow[] = useMemo(() => {
    const total = Math.max(1, salesTaxByLocation.reduce((sum, row) => sum + Number(row.tax || 0), 0));
    const max = Math.max(1, ...salesTaxByLocation.map((row) => Number(row.tax || 0)));
    return salesTaxByLocation.slice(0, 8).map((row) => ({
      name: row.city,
      value: Number(row.tax || 0),
      subtitle: `${Number(row.bookings || 0)} bookings · ${((Number(row.tax || 0) / total) * 100).toFixed(1)}% of tax`,
      ratio: Number(row.tax || 0) / max,
    }));
  }, [dashboard?.rangeMetrics?.tax, salesTaxByLocation]);

  const productRows: RankedRow[] = useMemo(() => {
    const max = Math.max(1, ...products.map((row) => Number(row.revenue || 0)));
    return products.slice(0, 8).map((row) => ({
      name: row.name,
      value: Number(row.revenue || 0),
      subtitle: `${Number(row.quantity || 0)} used / rented`,
      ratio: Number(row.revenue || 0) / max,
    }));
  }, [products]);

  const componentRows: RankedRow[] = useMemo(() => {
    const max = Math.max(1, ...components.map((row) => Number(row.quantity || 0)));
    return components.slice(0, 8).map((row) => ({
      name: row.name,
      value: Number(row.quantity || 0),
      subtitle: `${Number(row.quantity || 0)} used / rented`,
      ratio: Number(row.quantity || 0) / max,
    }));
  }, [components]);

  const paymentRows: RankedRow[] = useMemo(() => {
    const max = Math.max(1, ...paymentMethods.map((row) => Number(row.revenue || 0)));
    return paymentMethods.slice(0, 8).map((row) => ({
      name: row.name,
      value: Number(row.revenue || 0),
      subtitle: `${Number(row.quantity || 0)} used / rented`,
      ratio: Number(row.revenue || 0) / max,
    }));
  }, [paymentMethods]);

  return (
    <>
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor="#23313f" />}
      >
        <Text style={styles.eyebrow}>BOUNCE PARTY LA</Text>
        <Text style={styles.title}>Dashboard</Text>
        <Text style={styles.subtitle}>{displayName}</Text>

      <View style={styles.periodCard}>
        <View style={styles.periodTopRow}>
          <Text style={styles.periodTitle}>Report period</Text>
          <Pressable onPress={() => {
            setRangeStart(monthStartDate());
            setRangeEnd(today);
          }} style={styles.periodResetButton}>
            <Text style={styles.periodResetButtonText}>This month</Text>
          </Pressable>
        </View>
        <View style={styles.periodDateRow}>
          <Pressable onPress={() => setDatePickerTarget("from")} style={styles.periodDateButton}>
            <Text style={styles.periodDateLabel}>FROM</Text>
            <Text style={styles.periodDateValue}>{longDate(rangeStart)}</Text>
          </Pressable>
          <Pressable onPress={() => setDatePickerTarget("to")} style={styles.periodDateButton}>
            <Text style={styles.periodDateLabel}>TO</Text>
            <Text style={styles.periodDateValue}>{longDate(rangeEnd)}</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.quickActionsRow}>
        {canViewMessenger ? <Pressable onPress={onOpenMessenger} style={styles.quickActionCard}>
          <View style={styles.quickIconWrap}>
            <Text style={styles.quickIcon}>✉</Text>
            {unreadMessages > 0 ? (
              <View style={styles.quickUnreadBadge}>
                <Text style={styles.quickUnreadBadgeText}>{unreadMessages > 99 ? "99+" : unreadMessages}</Text>
              </View>
            ) : null}
          </View>
          <View style={styles.quickTextWrap}>
            <Text style={styles.quickTitle}>Messenger</Text>
            <Text style={styles.quickSubtitle}>Internal team chat</Text>
          </View>
        </Pressable> : null}

        <Pressable onPress={onOpenNotifications} style={styles.quickActionCard}>
          <View style={styles.quickIconWrap}>
            <Text style={styles.quickIcon}>●</Text>
            {unreadNotifications > 0 ? (
              <View style={styles.quickUnreadBadge}>
                <Text style={styles.quickUnreadBadgeText}>{unreadNotifications > 99 ? "99+" : unreadNotifications}</Text>
              </View>
            ) : null}
          </View>
          <View style={styles.quickTextWrap}>
            <Text style={styles.quickTitle}>Notifications</Text>
            <Text style={styles.quickSubtitle}>Operational updates</Text>
          </View>
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.loadingCard}><ActivityIndicator color="#23313f" /></View>
      ) : error ? (
        <View style={styles.errorCard}>
          <Text style={styles.errorTitle}>Could not load dashboard</Text>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable onPress={refresh} style={styles.retryButton}><Text style={styles.retryText}>Try again</Text></Pressable>
        </View>
      ) : (
        <>
          <View style={styles.grid}>
            {canViewBookings ? <Metric label="Bookings today" value={String(stats.bookingsToday)} /> : null}
            {canViewRoutes ? <Metric label="Deliveries today" value={String(stats.deliveriesToday)} /> : null}
            {canViewRoutes ? <Metric label="Pickups today" value={String(stats.pickupsToday)} /> : null}
            {canViewFinancials ? <Metric label="Balance due" value={money(stats.balanceDue)} /> : null}
          </View>

          <Text style={styles.sectionTitle}>Overview</Text>
          <View style={styles.card}>
            {canViewBookings ? <OverviewRow label="Active bookings" value={String(stats.activeBookings)} /> : null}
            <View style={styles.divider} />
            {canViewInventory ? <OverviewRow label="Available inventory units" value={String(stats.inventoryAvailable)} /> : null}
            <View style={styles.divider} />
            {canViewRoutes ? <OverviewRow label="Route stops today" value={String(stats.deliveriesToday + stats.pickupsToday)} /> : null}
          </View>

          {canViewFinancials ? (<>
          <Text style={styles.sectionTitle}>Revenue and cash collection</Text>
          <View style={styles.panel}>
            <Text style={styles.panelSubtitle}>Booked event revenue compared with payments actually received.</Text>
            {dailyTrend.length > 0 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chartScrollContent}>
                {dailyTrend.map((row) => (
                  <View key={row.date} style={styles.chartCol}>
                    <View style={styles.chartBars}>
                      <View style={[styles.salesBar, { height: `${Math.max(row.sales ? 3 : 0, (row.sales / maxTrend) * 100)}%` }]} />
                      <View style={[styles.paymentsBar, { height: `${Math.max(row.payments ? 3 : 0, (row.payments / maxTrend) * 100)}%` }]} />
                    </View>
                    <Text style={styles.chartDate}>{shortDate(row.date)}</Text>
                    <Text style={styles.chartNote}>{row.bookings} bk</Text>
                  </View>
                ))}
              </ScrollView>
            ) : (
              <EmptyAnalytics text="No trend data in the selected period yet." />
            )}
          </View>

          <Text style={styles.sectionTitle}>Booking map</Text>
          <View style={styles.panel}>
            <Text style={styles.panelSubtitle}>Client locations for bookings in the selected date range.</Text>
            {salesByLocation.length > 0 ? (
              <View style={styles.mapWrap}>
                <WebView
                  originWhitelist={["*"]}
                  source={{ html: mapHtml(salesByLocation.map((row) => ({ city: row.city, bookings: row.bookings, revenue: row.revenue }))) }}
                  javaScriptEnabled
                  scrollEnabled={false}
                />
              </View>
            ) : (
              <EmptyAnalytics text="Map points will appear after bookings have city/address data." />
            )}
          </View>

          <Text style={styles.sectionTitle}>Sales by location</Text>
          {locationRows.length > 0 ? (
            <ListCard rows={locationRows} format={(value) => money(value)} accentColor="#c9964f" />
          ) : (
            <EmptyAnalytics text="No location revenue entries yet." />
          )}

          <Text style={styles.sectionTitle}>Sales tax</Text>
          {taxRows.length > 0 ? (
            <ListCard rows={taxRows} format={(value) => money(value)} accentColor="#243342" />
          ) : (
            <EmptyAnalytics text="No sales-tax entries for this period." />
          )}

          <Text style={styles.sectionTitle}>Top products</Text>
          {productRows.length > 0 ? (
            <ListCard rows={productRows} format={(value) => money(value)} accentColor="#c9964f" />
          ) : (
            <EmptyAnalytics text="No popular product activity yet." />
          )}

          </>) : null}
          {canViewInventory ? (<>
          <Text style={styles.sectionTitle}>Most-used components</Text>
          {componentRows.length > 0 ? (
            <ListCard rows={componentRows} format={(value) => String(value)} accentColor="#c9964f" />
          ) : (
            <EmptyAnalytics text="No component usage data yet." />
          )}

          </>) : null}
          {canViewFinancials && dashboard?.permissions.canViewPayments === true ? (<>
          <Text style={styles.sectionTitle}>Payment methods</Text>
          {paymentRows.length > 0 ? (
            <ListCard rows={paymentRows} format={(value) => money(value)} accentColor="#c9964f" />
          ) : (
            <EmptyAnalytics text="No payment-method breakdown yet." />
          )}
          </>) : null}
        </>
      )}
      </ScrollView>

      <Modal
        visible={datePickerTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDatePickerTarget(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setDatePickerTarget(null)}>
          <Pressable style={styles.dateModalCard} onPress={() => undefined}>
            <View style={styles.dateModalHeader}>
              <Text style={styles.dateModalTitle}>{datePickerTarget === "from" ? "Start date" : "End date"}</Text>
              <Pressable onPress={() => setDatePickerTarget(null)}>
                <Text style={styles.dateModalDone}>Done</Text>
              </Pressable>
            </View>

            <DateTimePicker
              value={dateFromIso(datePickerTarget === "from" ? rangeStart : rangeEnd)}
              mode="date"
              display="default"
              onChange={(_event, picked) => {
                if (!picked) {
                  return;
                }

                const next = localDateFromValue(picked);

                if (datePickerTarget === "from") {
                  setRangeStart(next);
                  if (next > rangeEnd) {
                    setRangeEnd(next);
                  }
                  return;
                }

                setRangeEnd(next);
                if (next < rangeStart) {
                  setRangeStart(next);
                }
              }}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

function localDateFromValue(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function Metric({ label, value }: { label: string; value: string }) {
  return <View style={styles.metric}><Text style={styles.metricValue}>{value}</Text><Text style={styles.metricLabel}>{label}</Text></View>;
}

function OverviewRow({ label, value }: { label: string; value: string }) {
  return <View style={styles.row}><Text style={styles.rowLabel}>{label}</Text><Text style={styles.rowValue}>{value}</Text></View>;
}

function EmptyAnalytics({ text }: { text: string }) {
  return (
    <View style={styles.emptyStateCard}>
      <Text style={styles.emptyStateText}>{text}</Text>
    </View>
  );
}

function ListCard({
  rows,
  format,
  accentColor,
}: {
  rows: RankedRow[];
  format: (value: number) => string;
  accentColor: string;
}) {
  return (
    <View style={styles.listCard}>
      {rows.map((row, index) => (
        <View key={`${row.name}-${index}`} style={styles.listRowWrap}>
          <View style={styles.listRowTop}>
            <Text style={styles.listName}>{`${index + 1}. ${row.name}`}</Text>
            <Text style={styles.listValue}>{format(row.value)}</Text>
          </View>
          <Text style={styles.listSub}>{row.subtitle}</Text>
          <View style={styles.track}>
            <View style={[styles.fill, { width: `${Math.min(100, Math.max(0, row.ratio * 100))}%`, backgroundColor: accentColor }]} />
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f5f1e8" },
  content: { paddingHorizontal: 18, paddingTop: 62, paddingBottom: 120 },
  eyebrow: { color: "#b88645", fontSize: 11, fontWeight: "900", letterSpacing: 1.7 },
  title: { color: "#23313f", fontSize: 32, fontWeight: "900", marginTop: 6 },
  subtitle: { color: "#81766a", fontSize: 13, marginTop: 4 },
  periodCard: {
    backgroundColor: "#ffffff",
    borderRadius: 16,
    marginTop: 12,
    padding: 12,
  },
  periodTopRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  periodTitle: { color: "#23313f", fontSize: 12, fontWeight: "900" },
  periodResetButton: {
    backgroundColor: "#23313f",
    borderRadius: 999,
    minHeight: 28,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  periodResetButtonText: { color: "#ffffff", fontSize: 10, fontWeight: "900" },
  periodDateRow: {
    flexDirection: "row",
    gap: 8,
    marginTop: 10,
  },
  periodDateButton: {
    backgroundColor: "#f6f1e7",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e8dfd3",
    flex: 1,
    minHeight: 54,
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  periodDateLabel: { color: "#9a8d7e", fontSize: 9, fontWeight: "900", letterSpacing: 0.6 },
  periodDateValue: { color: "#23313f", fontSize: 12, fontWeight: "800", marginTop: 3 },
  quickActionsRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 14,
  },
  quickActionCard: {
    alignItems: "center",
    backgroundColor: "#ffffff",
    borderRadius: 16,
    flexDirection: "row",
    flex: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  quickIconWrap: {
    alignItems: "center",
    backgroundColor: "#23313f",
    borderRadius: 14,
    height: 42,
    justifyContent: "center",
    marginRight: 9,
    position: "relative",
    width: 42,
  },
  quickIcon: { color: "#ffffff", fontSize: 17, fontWeight: "900" },
  quickTextWrap: { flex: 1 },
  quickTitle: { color: "#23313f", fontSize: 12, fontWeight: "900" },
  quickSubtitle: { color: "#81766a", fontSize: 11, marginTop: 2 },
  quickUnreadBadge: {
    alignItems: "center",
    backgroundColor: "#c43f2f",
    borderRadius: 999,
    justifyContent: "center",
    position: "absolute",
    right: -7,
    top: -7,
    minHeight: 24,
    minWidth: 24,
    paddingHorizontal: 7,
  },
  quickUnreadBadgeText: {
    color: "#ffffff",
    fontSize: 10,
    fontWeight: "900",
  },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 22 },
  metric: { backgroundColor: "#ffffff", borderRadius: 20, minHeight: 118, padding: 16, width: "48%" },
  metricValue: { color: "#23313f", fontSize: 24, fontWeight: "900" },
  metricLabel: { color: "#6c6258", fontSize: 12, fontWeight: "700", lineHeight: 17, marginTop: 8 },
  sectionTitle: { color: "#23313f", fontSize: 18, fontWeight: "900", marginTop: 24, marginBottom: 10 },
  card: { backgroundColor: "#ffffff", borderRadius: 22, paddingHorizontal: 16 },
  row: { alignItems: "center", flexDirection: "row", justifyContent: "space-between", minHeight: 52 },
  rowLabel: { color: "#6c6258", fontSize: 13, fontWeight: "700" },
  rowValue: { color: "#23313f", fontSize: 14, fontWeight: "900" },
  divider: { backgroundColor: "#ebe5dc", height: 1 },
  loadingCard: { alignItems: "center", backgroundColor: "#ffffff", borderRadius: 22, justifyContent: "center", marginTop: 22, minHeight: 160 },
  errorCard: { backgroundColor: "#fff1f0", borderRadius: 22, marginTop: 22, padding: 18 },
  errorTitle: { color: "#8c2e2a", fontSize: 16, fontWeight: "900" },
  errorText: { color: "#7a4844", fontSize: 12, lineHeight: 18, marginTop: 6 },
  retryButton: { alignItems: "center", alignSelf: "flex-start", backgroundColor: "#23313f", borderRadius: 14, justifyContent: "center", marginTop: 14, minHeight: 42, paddingHorizontal: 18 },
  retryText: { color: "#ffffff", fontSize: 13, fontWeight: "900" },
  panel: {
    backgroundColor: "#ffffff",
    borderRadius: 22,
    padding: 14,
    marginTop: 4,
  },
  panelSubtitle: {
    color: "#6c6258",
    fontSize: 12,
    marginBottom: 10,
  },
  emptyStateCard: {
    alignItems: "flex-start",
    backgroundColor: "#f6f1e7",
    borderRadius: 14,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  emptyStateText: {
    color: "#7b7166",
    fontSize: 12,
    lineHeight: 18,
  },
  chartScrollContent: {
    gap: 8,
    paddingRight: 4,
  },
  chartCol: {
    width: 36,
    alignItems: "center",
  },
  chartBars: {
    height: 120,
    width: 30,
    borderRadius: 12,
    backgroundColor: "#f6f1e8",
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "center",
    gap: 3,
    paddingBottom: 3,
    overflow: "hidden",
  },
  salesBar: {
    width: 9,
    borderRadius: 7,
    backgroundColor: "#c9964f",
  },
  paymentsBar: {
    width: 9,
    borderRadius: 7,
    backgroundColor: "#23313f",
  },
  chartDate: {
    color: "#73685e",
    fontSize: 10,
    fontWeight: "700",
    marginTop: 5,
  },
  chartNote: {
    color: "#9b9085",
    fontSize: 9,
  },
  mapWrap: {
    borderRadius: 16,
    overflow: "hidden",
    height: 280,
    borderWidth: 1,
    borderColor: "#ebe5dc",
  },
  listCard: {
    backgroundColor: "#ffffff",
    borderRadius: 22,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 10,
  },
  listRowWrap: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#eee5d9",
    padding: 12,
    backgroundColor: "#fefdfb",
  },
  listRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  listName: {
    color: "#302a25",
    fontSize: 15,
    fontWeight: "900",
    flex: 1,
  },
  listValue: {
    color: "#302a25",
    fontSize: 14,
    fontWeight: "900",
  },
  listSub: {
    color: "#81766c",
    fontSize: 12,
    marginTop: 4,
  },
  track: {
    height: 10,
    borderRadius: 8,
    backgroundColor: "#f0ebe4",
    marginTop: 8,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 8,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(20,27,34,0.42)",
    justifyContent: "center",
    paddingHorizontal: 18,
  },
  dateModalCard: {
    backgroundColor: "#ffffff",
    borderRadius: 18,
    padding: 14,
  },
  dateModalHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 8,
  },
  dateModalTitle: { color: "#23313f", fontSize: 15, fontWeight: "900" },
  dateModalDone: { color: "#b88645", fontSize: 13, fontWeight: "900" },
});
