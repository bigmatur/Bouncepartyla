import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

import { getUnifiedAccess, isStaffRole } from "@/lib/auth/access";
import { loadGa4Analytics } from "@/lib/analytics/ga4";
import { createServiceClient } from "@/lib/supabase/service";

export const dynamic = "force-dynamic";

function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ success: false, error: message }, { status: 401 });
}

function forbidden(message = "Access denied") {
  return NextResponse.json({ success: false, error: message }, { status: 403 });
}

type SearchParams = {
  range?: string;
  from?: string;
  to?: string;
};

function isoDate(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(value: Date, days: number) {
  const result = new Date(value);
  result.setDate(result.getDate() + days);
  return result;
}

function startOfWeek(value: Date) {
  const result = new Date(value);
  const day = result.getDay();
  result.setDate(result.getDate() + (day === 0 ? -6 : 1 - day));
  result.setHours(0, 0, 0, 0);
  return result;
}

function resolveRange(params: SearchParams) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const range = params.range || "this_month";

  if (range === "today") return { range, from: isoDate(today), to: isoDate(today) };
  if (range === "yesterday") {
    const day = addDays(today, -1);
    return { range, from: isoDate(day), to: isoDate(day) };
  }
  if (range === "this_week") return { range, from: isoDate(startOfWeek(today)), to: isoDate(today) };
  if (range === "last_week") {
    const thisWeek = startOfWeek(today);
    return { range, from: isoDate(addDays(thisWeek, -7)), to: isoDate(addDays(thisWeek, -1)) };
  }
  if (range === "last_month") {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 0);
    return { range, from: isoDate(first), to: isoDate(last) };
  }
  if (range === "custom" && params.from && params.to) {
    return {
      range,
      from: params.from <= params.to ? params.from : params.to,
      to: params.from <= params.to ? params.to : params.from,
    };
  }

  return {
    range: "this_month",
    from: isoDate(new Date(today.getFullYear(), today.getMonth(), 1)),
    to: isoDate(today),
  };
}

function first<T = any>(value: T | T[] | null | undefined): T | null {
  return Array.isArray(value) ? value[0] || null : value || null;
}

function pretty(value: unknown) {
  return String(value || "Unknown")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function getLosAngelesToday() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(now);
  const y = parts.find((part) => part.type === "year")?.value || "1970";
  const m = parts.find((part) => part.type === "month")?.value || "01";
  const d = parts.find((part) => part.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

function countyDisplayName(value: unknown) {
  const raw = String(value || "").trim();

  if (!raw || raw === "-" || raw.toLowerCase() === "unknown county") {
    return "Unknown county";
  }

  const normalized = raw
    .toLowerCase()
    .replace(/\b\w/g, (character) => character.toUpperCase());

  return /\bcounty$/i.test(normalized)
    ? normalized
    : `${normalized} County`;
}

async function authenticate(request: Request) {
  const authHeader = String(request.headers.get("authorization") || "").trim();
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";

  if (!token) return { response: unauthorized() } as const;

  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const anonKey = String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();

  if (!url || !anonKey) {
    return {
      response: NextResponse.json(
        { success: false, error: "Server Supabase configuration is missing." },
        { status: 500 },
      ),
    } as const;
  }

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  const userResult = await supabase.auth.getUser(token);

  if (userResult.error || !userResult.data.user) {
    return { response: unauthorized("Invalid or expired session.") } as const;
  }

  const access = await getUnifiedAccess(supabase);

  if (!access.user || !access.isActive || !isStaffRole(access.role) || !access.can("dashboard.view") || !access.can("bookings.view")) {
    return { response: forbidden("Access denied. Missing permission: dashboard.view") } as const;
  }

  return {
    access,
    service: createServiceClient(),
  } as const;
}

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const period = resolveRange({
    range: url.searchParams.get("range") || undefined,
    from: url.searchParams.get("from") || undefined,
    to: url.searchParams.get("to") || undefined,
  });

  const fromTs = `${period.from}T00:00:00`;
  const toTs = `${period.to}T23:59:59.999`;
  const laToday = getLosAngelesToday();

  const canViewFinancials = auth.access.can("bookings.view_financials");
  const canViewPayments = canViewFinancials && auth.access.can("payments.view");
  const canViewInventory = auth.access.can("inventory.view");
  const canViewRoutes = auth.access.can("routes.view");
  const canViewReports = auth.access.can("reports.view");

  const [bookingsResult, paymentsResult, itemsResult, reservationsResult, modifiersResult, inventoryResult, routesResult, todayRouteStopsResult] = await Promise.all([
    auth.service
      .from("bookings")
      .select(`
        id, booking_number, status, event_date, total_amount, balance_due,
        deposit_amount, discount_amount, delivery_fee, tax_amount, created_at,
        setup_address, setup_city, setup_state, setup_zip,
        customers (full_name)
      `)
      .gte("event_date", period.from)
      .lte("event_date", period.to)
      .order("event_date", { ascending: true })
      .limit(500),
    canViewPayments
      ? auth.service
          .from("payments")
          .select("id, booking_id, amount, method, status, tip_amount, external_reference, note, paid_at, created_at")
          .gte("paid_at", fromTs)
          .lte("paid_at", toTs)
          .order("paid_at", { ascending: false })
          .limit(500)
      : Promise.resolve({ data: [], error: null } as any),
    canViewFinancials
      ? auth.service
          .from("booking_items")
          .select(`
            id, booking_id, quantity, unit_price, subtotal,
            products (id, name), bookings!inner (event_date, status)
          `)
          .gte("bookings.event_date", period.from)
          .lte("bookings.event_date", period.to)
      : Promise.resolve({ data: [], error: null } as any),
    canViewInventory
      ? auth.service
          .from("inventory_reservations")
          .select(`
            id, quantity, status,
            inventory_items (id, name, sku),
            bookings!inner (event_date, status)
          `)
          .gte("bookings.event_date", period.from)
          .lte("bookings.event_date", period.to)
      : Promise.resolve({ data: [], error: null } as any),
    canViewFinancials
      ? auth.service
          .from("booking_modifiers")
          .select(`
            id, quantity, unit_price, subtotal,
            modifiers (id, name),
            bookings!inner (event_date, status)
          `)
          .gte("bookings.event_date", period.from)
          .lte("bookings.event_date", period.to)
      : Promise.resolve({ data: [], error: null } as any),
    canViewInventory
      ? auth.service.from("inventory_units").select("id, status")
      : Promise.resolve({ data: [], error: null } as any),
    canViewRoutes
      ? auth.service
          .from("route_stops")
          .select("id, stop_type, status, stop_date")
          .gte("stop_date", period.from)
          .lte("stop_date", period.to)
      : Promise.resolve({ data: [], error: null } as any),
    canViewRoutes
      ? auth.service
          .from("route_stops")
          .select("id, stop_type, status, stop_date")
          .eq("stop_date", laToday)
      : Promise.resolve({ data: [], error: null } as any),
  ]);

  const coreResults: Array<{ name: string; result: any }> = [
    { name: "bookings", result: bookingsResult },
    { name: "payments", result: paymentsResult },
    { name: "booking_items", result: itemsResult },
    { name: "inventory_reservations", result: reservationsResult },
    { name: "booking_modifiers", result: modifiersResult },
    { name: "inventory_units", result: inventoryResult },
    { name: "route_stops", result: routesResult },
    { name: "route_stops_today", result: todayRouteStopsResult },
  ];

  for (const entry of coreResults) {
    if (entry.result?.error) {
      const message = String(entry.result.error.message || "").trim();
      const sanitized = message ? `Dashboard query failed (${entry.name}): ${message}` : `Dashboard query failed (${entry.name}).`;
      return NextResponse.json({ success: false, error: sanitized }, { status: 400 });
    }
  }

  const redactedBookings = (bookingsResult.data || []).map((booking: any) => ({
    ...booking,
    customers: auth.access.can("customers.view") ? booking.customers : null,
    total_amount: canViewFinancials ? booking.total_amount : null,
    balance_due: canViewFinancials ? booking.balance_due : null,
    deposit_amount: canViewFinancials ? booking.deposit_amount : null,
    discount_amount: canViewFinancials ? booking.discount_amount : null,
    delivery_fee: canViewFinancials ? booking.delivery_fee : null,
    tax_amount: canViewFinancials ? booking.tax_amount : null,
  }));

  const payments = (paymentsResult.data || []) as any[];
  const items = (itemsResult.data || []) as any[];
  const reservations = (reservationsResult.data || []) as any[];
  const modifiers = (modifiersResult.data || []) as any[];
  const inventory = (inventoryResult.data || []) as any[];
  const routes = (routesResult.data || []) as any[];
  const todayRouteStops = (todayRouteStopsResult.data || []) as any[];

  const excluded = new Set(["cancelled", "archived"]);
  const activeBookings = redactedBookings.filter((b: any) => !excluded.has(String(b.status || "").toLowerCase()));

  const successfulPayments = payments.filter((payment) =>
    ["paid", "completed", "succeeded", "success"].includes(String(payment.status || "paid").toLowerCase()),
  );

  const gross = activeBookings.reduce((sum: number, booking: any) => sum + Number(booking.total_amount || 0), 0);
  const collected = successfulPayments.reduce((sum: number, payment: any) => sum + Number(payment.amount || 0), 0);
  const outstanding = activeBookings.reduce((sum: number, booking: any) => sum + Math.max(0, Number(booking.balance_due || 0)), 0);
  const discounts = activeBookings.reduce((sum: number, booking: any) => sum + Number(booking.discount_amount || 0), 0);
  const tax = activeBookings.reduce((sum: number, booking: any) => sum + Number(booking.tax_amount || 0), 0);
  const delivery = activeBookings.reduce((sum: number, booking: any) => sum + Number(booking.delivery_fee || 0), 0);
  const average = activeBookings.length ? gross / activeBookings.length : 0;
  const tips = successfulPayments.reduce((sum: number, payment: any) => sum + Number(payment.tip_amount || 0), 0);

  const inventoryCounts = {
    available: inventory.filter((unit: any) => ["available", "returned"].includes(String(unit.status || "").toLowerCase())).length,
    active: inventory.filter((unit: any) => ["reserved", "picked", "loaded", "installed"].includes(String(unit.status || "").toLowerCase())).length,
    problem: inventory.filter((unit: any) => ["dirty", "cleaning", "damaged", "repair_needed", "in_repair", "lost"].includes(String(unit.status || "").toLowerCase())).length,
  };

  const completedStops = routes.filter((route: any) =>
    ["completed", "installed", "picked_up"].includes(String(route.status || "").toLowerCase()),
  ).length;

  const todayBookingsResult = await auth.service.from("bookings").select("status, balance_due").eq("event_date", laToday);
  if (todayBookingsResult.error) return NextResponse.json({ success: false, error: "Dashboard today bookings query failed." }, { status: 400 });
  const todayActive = (todayBookingsResult.data || []).filter((booking) => !excluded.has(String(booking.status || "").toLowerCase())).map((booking) => ({ ...booking, balance_due: canViewFinancials ? booking.balance_due : null }));
  const todayDeliveries = todayRouteStops.filter((stop: any) => String(stop.stop_type || "").toLowerCase() === "delivery").length;
  const todayPickups = todayRouteStops.filter((stop: any) => String(stop.stop_type || "").toLowerCase() === "pickup").length;
  const todayBalanceDue = todayActive.reduce((sum: number, booking: any) => sum + Number(booking.balance_due || 0), 0);

  const daily: Array<{ date: string; sales: number; payments: number; bookings: number }> = [];
  for (let cursor = new Date(`${period.from}T00:00:00`), end = new Date(`${period.to}T00:00:00`); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
    daily.push({ date: isoDate(cursor), sales: 0, payments: 0, bookings: 0 });
  }
  const dailyMap = new Map(daily.map((row) => [row.date, row]));
  activeBookings.forEach((booking: any) => {
    const row = dailyMap.get(String(booking.event_date || ""));
    if (row) {
      row.sales += Number(booking.total_amount || 0);
      row.bookings += 1;
    }
  });
  successfulPayments.forEach((payment: any) => {
    const row = dailyMap.get(String(payment.paid_at || payment.created_at || "").slice(0, 10));
    if (row) row.payments += Number(payment.amount || 0);
  });

  function aggregate(source: any[], nameGetter: (row: any) => string, quantityGetter: (row: any) => number, revenueGetter: (row: any) => number) {
    const map = new Map<string, { name: string; quantity: number; revenue: number }>();
    source.forEach((row) => {
      const booking = first(row.bookings);
      if (excluded.has(String(booking?.status || "").toLowerCase())) return;
      const name = nameGetter(row) || "Unknown";
      const current = map.get(name) || { name, quantity: 0, revenue: 0 };
      current.quantity += quantityGetter(row);
      current.revenue += revenueGetter(row);
      map.set(name, current);
    });
    return [...map.values()];
  }

  const products = aggregate(
    items,
    (row) => first(row.products)?.name,
    (row) => Math.max(1, Number(row.quantity || 1)),
    (row) => Number(row.subtotal ?? Number(row.unit_price || 0) * Number(row.quantity || 1)),
  ).sort((a, b) => b.revenue - a.revenue);

  const components = aggregate(
    reservations,
    (row) => first(row.inventory_items)?.name,
    (row) => Number(row.quantity || 0),
    () => 0,
  ).sort((a, b) => b.quantity - a.quantity);

  const addOns = aggregate(
    modifiers,
    (row) => first(row.modifiers)?.name,
    (row) => Math.max(1, Number(row.quantity || 1)),
    (row) => Number(row.subtotal ?? Number(row.unit_price || 0) * Number(row.quantity || 1)),
  ).sort((a, b) => b.revenue - a.revenue);

  const paymentMethods = successfulPayments.reduce<Record<string, { name: string; quantity: number; revenue: number }>>((accumulator, payment) => {
    const name = pretty(payment.method);
    const current = accumulator[name] || { name, quantity: 0, revenue: 0 };
    current.quantity += 1;
    current.revenue += Number(payment.amount || 0);
    accumulator[name] = current;
    return accumulator;
  }, {});

  const bookingMapPoints = activeBookings
    .map((booking: any) => {
      const address = [booking.setup_address, booking.setup_city, booking.setup_state, booking.setup_zip]
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .join(", ");
      const customer = first<any>(booking.customers);

      return {
        id: String(booking.id),
        bookingNumber: String(booking.booking_number || "Booking"),
        customerName: auth.access.can("customers.view") ? String(customer?.full_name || "Customer") : "Customer",
        eventDate: String(booking.event_date || ""),
        address,
        city: String(booking.setup_city || "").trim() || "Unknown city",
        totalAmount: Number(booking.total_amount || 0),
      };
    })
    .filter((booking: any) => Boolean(booking.address));

  const locationZipCodes = Array.from(
    new Set(
      activeBookings
        .map((booking: any) => String(booking?.setup_zip || "").trim())
        .filter(Boolean),
    ),
  );

  let locationTaxRows: any[] = [];

  if (canViewFinancials && locationZipCodes.length > 0) {
    const locationTaxResult = await auth.service
      .from("tax_rates_cache")
      .select("zip, tax_area_code, created_at")
      .in("zip", locationZipCodes)
      .order("created_at", { ascending: false });

    if (locationTaxResult.error) {
      return NextResponse.json(
        { success: false, error: `Dashboard query failed (tax_rates_cache): ${locationTaxResult.error.message}` },
        { status: 400 },
      );
    }

    locationTaxRows = locationTaxResult.data || [];
  }

  const locationCountyByZip = new Map<string, string>();

  for (const row of locationTaxRows) {
    const zip = String(row?.zip || "").trim();
    if (!zip || locationCountyByZip.has(zip)) continue;

    const rawCounty = String(row?.tax_area_code || "").trim();
    locationCountyByZip.set(zip, rawCounty || "Unknown county");
  }

  const cityMap = new Map<string, { city: string; county: string; bookings: number; revenue: number; tax: number }>();

  for (const booking of activeBookings) {
    const zip = String(booking?.setup_zip || "").trim();
    const county = countyDisplayName(locationCountyByZip.get(zip) || "Unknown county");
    const rawCity = String(booking?.setup_city || "").trim() || "Unknown city";
    const cityName = rawCity.replace(/\s+/g, " ");
    const cityKey = cityName.toLowerCase();
    const revenue = Number(booking?.total_amount || 0);
    const bookingTax = Number(booking?.tax_amount || 0);

    const cityRow = cityMap.get(cityKey) || {
      city: cityName,
      county,
      bookings: 0,
      revenue: 0,
      tax: 0,
    };

    cityRow.bookings += 1;
    cityRow.revenue += revenue;
    cityRow.tax += bookingTax;
    cityMap.set(cityKey, cityRow);
  }

  const salesByLocation = [...cityMap.values()].sort(
    (a, b) =>
      b.bookings - a.bookings ||
      b.revenue - a.revenue ||
      a.city.localeCompare(b.city),
  );

  const salesTaxByLocation = [...salesByLocation].sort(
    (a, b) => b.tax - a.tax || a.city.localeCompare(b.city),
  );

  const ga4Analytics = canViewReports ? await loadGa4Analytics({ from: period.from, to: period.to }) : null;

  const availableViews = [
    "overview",
    ...(canViewFinancials ? ["products"] : []),
    ...(canViewInventory ? ["components"] : []),
    ...(canViewPayments ? ["payments"] : []),
    ...(canViewReports ? ["analytics"] : []),
  ];

  return NextResponse.json({
    success: true,
    data: {
      period,
      availableViews,
      bookings: redactedBookings,
      payments,
      routeStops: routes,
      inventoryUnits: inventory,
      permissions: {
        canViewFinancials,
        canViewPayments,
        canViewInventory,
        canViewRoutes,
        canViewReports,
      },
      todayMetrics: {
        date: laToday,
        bookingsToday: todayActive.length,
        deliveriesToday: todayDeliveries,
        pickupsToday: todayPickups,
        balanceDueToday: todayBalanceDue,
        routeStopsToday: todayDeliveries + todayPickups,
      },
      rangeMetrics: {
        activeBookings: activeBookings.length,
        gross,
        collected,
        outstanding,
        discounts,
        tax,
        delivery,
        average,
        tips,
        completedStops,
        totalStops: routes.length,
        inventoryCounts,
      },
      trends: {
        daily,
      },
      topLists: {
        products,
        components,
        addOns,
        paymentMethods: Object.values(paymentMethods).sort((a, b) => b.revenue - a.revenue),
      },
      locationAnalytics: {
        salesByLocation,
        salesTaxByLocation,
      },
      bookingMapPoints,
      analytics: ga4Analytics,
    },
  });
}
