"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

export type OptionTextField = {
  id: string;
  itemLabel: string;
  optionLabel: string;
  fieldLabel: string;
  value: string;
  required: boolean;
  maxLength: number;
};

export default function OptionTextForm({ fields, action, backHref }: {
  fields: OptionTextField[];
  action: (formData: FormData) => Promise<{ ok: boolean; message: string }>;
  backHref: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");
  return (
    <form className="space-y-4" onSubmit={async (event) => {
      event.preventDefault();
      if (submitting.current) return;
      const formData = new FormData(event.currentTarget);
      submitting.current = true;
      setPending(true);
      setError("");
      try {
        const result = await action(formData);
        if (!result.ok) { setError(result.message); return; }
        router.push(backHref + "?saved=option-text");
        router.refresh();
      } catch {
        setError("Text could not be saved. Reload the booking before retrying.");
      } finally {
        submitting.current = false;
        setPending(false);
      }
    }}>
      <fieldset disabled={pending} className="space-y-4">
        {fields.map(field => (
          <label key={field.id} className="block rounded-2xl border border-[#eee5d9] bg-[#fcfaf7] p-4">
            <span className="block text-xs font-semibold text-[#6c6258]">{field.itemLabel} · {field.optionLabel}</span>
            <span className="mt-1 block text-sm font-semibold">{field.fieldLabel} ({field.required ? "required" : "optional"}, max {field.maxLength})</span>
            <textarea name={`text_${field.id}`} defaultValue={field.value} rows={3}
              className="mt-2 w-full rounded-xl border border-[#d8cec0] bg-white px-3 py-2 text-sm" />
          </label>
        ))}
      </fieldset>
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      <button type="submit" disabled={pending} className="rounded-full bg-[#23313f] px-6 py-3 text-sm font-semibold text-white disabled:opacity-50">
        {pending ? "Saving..." : "Save text only"}
      </button>
    </form>
  );
}
