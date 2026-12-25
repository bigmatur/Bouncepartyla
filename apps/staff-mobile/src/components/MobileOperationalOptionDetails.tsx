import React from "react";
import { StyleSheet, Text, View } from "react-native";

export type MobileOperationalOptionDetail = {
  id: string;
  bookingItemId: string | null;
  productName: string | null;
  label: string;
  text: string;
  quantity?: number;
  groupName?: string;
};

export function normalizeOperationalOptionDetails(value: unknown): MobileOperationalOptionDetail[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: MobileOperationalOptionDetail[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" ||
      seen.has(row.id) || typeof row.text !== "string" ||
      Array.from(row.text).length > 1000) continue;
    seen.add(row.id);
    result.push({
      id: row.id,
      bookingItemId: typeof row.bookingItemId === "string" ? row.bookingItemId : null,
      productName: typeof row.productName === "string" ? row.productName : null,
      label: typeof row.label === "string" ? row.label : "Option details",
      text: row.text,
      quantity: typeof row.quantity === "number" && Number.isFinite(row.quantity) && row.quantity > 0 ? row.quantity : undefined,
      groupName: typeof row.groupName === "string" && row.groupName.trim() ? row.groupName.trim() : undefined,
    });
    if (result.length === 600) break;
  }
  return result;
}

export default function MobileOperationalOptionDetails({ details, compact = false }: {
  details?: readonly MobileOperationalOptionDetail[];
  compact?: boolean;
}) {
  if (!details?.length) return null;
  const visible = compact ? details.slice(0, 1) : details;
  return (
    <View style={styles.panel}>
      <Text style={styles.heading}>Option details ({details.length})</Text>
      {visible.map(row => (
        <View key={row.id} style={styles.item}>
          <Text style={styles.label} numberOfLines={compact ? 1 : undefined}>
            {row.productName || "Unlinked / unavailable item"} · {row.groupName ? `${row.groupName} — ` : ""}{row.label}{row.quantity != null ? ` × ${row.quantity}` : ""}
          </Text>
          {row.text.trim() ? (<Text style={styles.text} numberOfLines={compact ? 2 : undefined} selectable={!compact}>{row.text}</Text>) : null}
        </View>
      ))}
      {compact && details.length > 1 ? <Text style={styles.label}>Open stop for all details</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { marginTop: 6, padding: 8, backgroundColor: "#fcfaf7", borderRadius: 10, borderWidth: 1, borderColor: "#e8decf" },
  heading: { color: "#23313f", fontWeight: "700", fontSize: 12 },
  item: { marginTop: 5 },
  label: { color: "#6c6258", fontWeight: "600", fontSize: 11 },
  text: { color: "#23313f", fontSize: 13, lineHeight: 18 },
});
