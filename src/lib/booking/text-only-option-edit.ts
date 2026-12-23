// The server passes a booking-scoped snapshot; the RPC rechecks every identity.
export type OptionTextSnapshot = {
  id: string;
  item_id: string;
  group_id: string;
  option_id: string;
  expected_text: string | null;
};
export const TEXT_ONLY_MAX_ROWS = 200;
export const TEXT_ONLY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = "text_";
const lineEndings = (text: string) => text.replace(/\r\n?/g, "\n");

export function buildTextOnlyChanges(rows: OptionTextSnapshot[], form: FormData) {
  if (!Array.isArray(rows) || rows.length > TEXT_ONLY_MAX_ROWS) throw new Error("Too many option fields.");
  const seen = new Set<string>();
  const changes: Array<OptionTextSnapshot & { text: string }> = [];
  for (const row of rows) {
    if (![row.id, row.item_id, row.group_id, row.option_id].every(id => typeof id === "string" && TEXT_ONLY_UUID.test(id)) ||
        seen.has(row.id) || !(row.expected_text === null || typeof row.expected_text === "string")) {
      throw new Error("Invalid option identity.");
    }
    seen.add(row.id);
    const values = form.getAll(PREFIX + row.id);
    if (values.length !== 1 || typeof values[0] !== "string") throw new Error("Missing or duplicate option text.");
    const raw = lineEndings(values[0]);
    if (raw === lineEndings(row.expected_text ?? "")) continue;
    if (Array.from(raw).length > 2000) throw new Error("Option text is too long.");
    const text = raw.trim();
    if (Array.from(text).length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      throw new Error("Option text must contain at most 1000 valid characters.");
    }
    changes.push({ ...row, text });
  }
  for (const name of Array.from(form.keys())) {
    if (name.startsWith(PREFIX) && !seen.has(name.slice(PREFIX.length))) throw new Error("Unexpected option text.");
  }
  return changes;
}
