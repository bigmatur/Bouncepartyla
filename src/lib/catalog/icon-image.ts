import "server-only";

import sharp from "sharp";

export const ICON_BUCKET = "catalog-icons";
export const ICON_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const ICON_MAX_REQUEST_BYTES = ICON_MAX_FILE_BYTES + 64 * 1024;
export const ICON_PATH_PATTERN =
  /^booking-icons\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|webp)$/;

const MAX_DIMENSION = 4096;
const MAX_PIXELS = MAX_DIMENSION * MAX_DIMENSION;
const OUTPUT_DIMENSION = 256;

export class IconInputError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
  }
}

// Read a bounded multipart body, even if Content-Length is absent or false.
export async function readIconForm(request: Request): Promise<FormData> {
  const contentType = request.headers.get("content-type") || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    throw new IconInputError("Multipart form data is required.", 415);
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new IconInputError("Invalid request size.");
    }
    if (length > ICON_MAX_REQUEST_BYTES) {
      throw new IconInputError("Request is too large.", 413);
    }
  }

  if (!request.body) throw new IconInputError("Missing request body.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > ICON_MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new IconInputError("Request is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return await new Response(body.buffer, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    throw new IconInputError("Invalid multipart form.");
  }
}

export async function normalizeIconImage(value: FormDataEntryValue | null) {
  if (!value || typeof value === "string" || !value.size) {
    throw new IconInputError("Choose a PNG or WebP image.");
  }
  if (value.size > ICON_MAX_FILE_BYTES) {
    throw new IconInputError("Image must be 2 MB or smaller.", 413);
  }

  const bytes = Buffer.from(await value.arrayBuffer());
  const isPng = bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP";

  // Never pass SVG or other unaccepted formats into the decoder.
  if (!isPng && !isWebp) {
    throw new IconInputError("Only PNG and WebP images are accepted.", 415);
  }
  if (value.type && value.type !== "application/octet-stream" &&
      value.type !== (isPng ? "image/png" : "image/webp")) {
    throw new IconInputError("File type does not match the image.", 415);
  }

  try {
    const image = sharp(bytes, {
      failOn: "warning",
      limitInputPixels: MAX_PIXELS,
      animated: false,
    });
    const metadata = await image.metadata();
    const width = metadata.width || 0;
    const height = metadata.height || 0;
    if (metadata.format !== (isPng ? "png" : "webp") ||
        width < 1 || height < 1 ||
        width > MAX_DIMENSION || height > MAX_DIMENSION ||
        width * height > MAX_PIXELS || (metadata.pages || 1) > 1) {
      throw new IconInputError("Invalid image dimensions or unsupported animated image.");
    }

    // Re-encode, strip metadata by default, keep transparency, do not enlarge.
    const output = await image
      .resize({ width: OUTPUT_DIMENSION, height: OUTPUT_DIMENSION, fit: "inside",
        withoutEnlargement: true })
      .webp({ lossless: true })
      .toBuffer({ resolveWithObject: true });

    if (output.data.length < 1 || output.data.length > ICON_MAX_FILE_BYTES ||
        output.info.width > OUTPUT_DIMENSION || output.info.height > OUTPUT_DIMENSION) {
      throw new IconInputError("Could not prepare a valid icon.");
    }
    return output.data;
  } catch (error) {
    if (error instanceof IconInputError) throw error;
    throw new IconInputError("Invalid or damaged PNG/WebP image.");
  }
}
