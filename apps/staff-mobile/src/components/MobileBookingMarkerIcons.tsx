import { Image, StyleSheet, Text, View } from "react-native";

export type MobileBookingMarkerIcon = {
  id: string;
  publicUrl: string;
  label: string;
};

export function normalizeBookingMarkerIcons(value: unknown): MobileBookingMarkerIcon[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const icons: MobileBookingMarkerIcon[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const { id, publicUrl, label } = raw;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    if (typeof publicUrl !== "string" ||
        !/^https:\/\/[^/\s]+\/storage\/v1\/object\/public\/catalog-icons\/booking-icons\/[0-9a-f-]{36}\.(?:webp|png)$/i.test(publicUrl)) continue;
    if (typeof label !== "string" || !label.trim()) continue;
    seen.add(id);
    icons.push({ id, publicUrl, label });
  }
  return icons;
}

export default function MobileBookingMarkerIcons({
  icons,
  size = 20,
  maxItems,
}: {
  icons?: readonly MobileBookingMarkerIcon[] | null;
  size?: 16 | 20 | 24 | 28;
  maxItems?: number;
}) {
  if (!icons?.length) return null;
  const visible = maxItems == null ? icons : icons.slice(0, maxItems);
  const remaining = icons.length - visible.length;
  return (
    <View style={styles.row}>
      {visible.map(icon => (
        <Image
          key={icon.id}
          source={{ uri: icon.publicUrl }}
          resizeMode="contain"
          style={{ width: size, height: size }}
          accessible
          accessibilityLabel={icon.label}
        />
      ))}
      {remaining > 0 ? (
        <Text style={styles.more} accessibilityLabel={icons.slice(visible.length).map(icon => icon.label).join(", ")}>
          +{remaining}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, marginTop: 5 },
  more: { color: "#6c6258", fontSize: 11, fontWeight: "600" },
});
