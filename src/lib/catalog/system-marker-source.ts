// Visual classification only. Never use this for eligibility, pricing or inventory.
export const SYSTEM_MARKER_SOURCES = [
  ["backyard", "House / Backyard"],
  ["park", "Park"],
  ["indoor_venue", "Indoor venue"],
  ["school", "School"],
  ["church", "Church"],
  ["other", "Other venue"],
  ["generator", "Generator required"],
] as const;

export type SystemMarkerSource = typeof SYSTEM_MARKER_SOURCES[number][0];

export function isSystemMarkerSource(value: unknown): value is SystemMarkerSource {
  return SYSTEM_MARKER_SOURCES.some(([source]) => source === value);
}
