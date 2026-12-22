"use client";

import type { CustomTextSettings } from "@/lib/catalog/modifier-custom-text";

const inputClass = "w-full rounded-xl border border-[#d8cec0] bg-white px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-[#d8e8f7]";

export default function CustomTextSettingsField({ settings }: { settings?: CustomTextSettings }) {
  const mode = settings?.custom_text_enabled
    ? settings.custom_text_required ? "required" : "optional"
    : "disabled";

  return (
    <div className="space-y-3 rounded-2xl border border-[#eee5d9] bg-[#fcfaf7] p-3">
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.12em] text-[#9a7a49]">Customer text field</div>
        <p className="mt-1 text-xs text-[#6c6258]">Configure a text response for this option. Booking integration is pending; do not enable in production yet.</p>
      </div>
      <label className="block">
        <span className="mb-1 block text-xs font-semibold text-[#23313f]">Text entry</span>
        <select name="customTextMode" defaultValue={mode} className={inputClass}>
          <option value="disabled">Disabled</option>
          <option value="optional">Optional</option>
          <option value="required">Required</option>
        </select>
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-[#23313f]">Field label</span>
          <input name="customTextLabel" defaultValue={settings?.custom_text_label || ""}
            placeholder="Specify your preferred colors" className={inputClass} maxLength={120} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-[#23313f]">Field placeholder</span>
          <input name="customTextPlaceholder" defaultValue={settings?.custom_text_placeholder || ""}
            placeholder="e.g. Lavender and sage green" className={inputClass} maxLength={250} />
        </label>
      </div>
      <label className="block max-w-xs">
        <span className="mb-1 block text-xs font-semibold text-[#23313f]">Maximum characters</span>
        <input name="customTextMaxLength" type="number" min={1} max={1000} step={1}
          required defaultValue={settings?.custom_text_max_length ?? 250} className={inputClass} />
      </label>
    </div>
  );
}
