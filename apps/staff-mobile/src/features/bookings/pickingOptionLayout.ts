import type { MobileOperationalOptionDetail as OperationalOptionDetail } from "../../components/MobileOperationalOptionDetails";

type StockRow = {
  id: string;
  bookingItemId: string;
  inventoryItemId: string;
  isAdditional: boolean;
  status: string;
};
type BookingModifierLink = {
  id: string;
  booking_item_id?: string | null;
  inventory_item_id?: string | null;
  track_inventory?: boolean | null;
};

const key = (bookingItemId: string, inventoryItemId: string) =>
  JSON.stringify([bookingItemId, inventoryItemId]);
const inactive = (status: string) =>
  ["cancelled", "canceled", "released", "refunded", "voided"].includes(status.toLowerCase());

// This is presentation only: use the already rendered additional stock rows.
// Never create rows, change quantities, or infer a match from names or catalog defaults.
export function partitionPickingOptions(
  details: readonly OperationalOptionDetail[] = [],
  modifiers: readonly BookingModifierLink[] = [],
  stockRows: readonly StockRow[] = [],
) {
  const links = new Map(modifiers.map(modifier => [modifier.id, modifier]));
  const firstStockRowByKey = new Map<string, StockRow>();
  for (const row of stockRows) {
    if (!row.isAdditional || !row.bookingItemId || !row.inventoryItemId || inactive(row.status)) continue;
    const rowKey = key(row.bookingItemId, row.inventoryItemId);
    if (!firstStockRowByKey.has(rowKey)) firstStockRowByKey.set(rowKey, row);
  }

  const informational: OperationalOptionDetail[] = [];
  const attachedByRowId = new Map<string, OperationalOptionDetail[]>();
  const unmatchedStockIds = new Set<string>();
  for (const detail of details) {
    const modifier = links.get(detail.id);
    const inventoryItemId = modifier?.inventory_item_id;
    const stockRow = detail.bookingItemId && inventoryItemId &&
      modifier?.booking_item_id === detail.bookingItemId
      ? firstStockRowByKey.get(key(detail.bookingItemId, inventoryItemId))
      : undefined;
    if (stockRow) {
      const attached = attachedByRowId.get(stockRow.id) || [];
      attached.push(detail);
      attachedByRowId.set(stockRow.id, attached);
    } else {
      informational.push(detail);
      if (modifier?.track_inventory === true ||
          (modifier?.track_inventory == null && inventoryItemId)) unmatchedStockIds.add(detail.id);
    }
  }

  return { informational, attachedByRowId, unmatchedStockIds };
}
