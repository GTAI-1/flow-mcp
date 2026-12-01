import { createHash } from "node:crypto";

// What a picture file is, read from its own bytes: never trust a name or a mime type sent by a caller.

export type ImageKind = "png" | "jpeg" | "webp";
export const MIME_OF: Record<ImageKind, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };
export const EXT_OF: Record<ImageKind, string> = { png: ".png", jpeg: ".jpg", webp: ".webp" };

export interface ImageInfo {
  kind: ImageKind;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

function pngSize(b: Buffer): [number, number] | undefined {
  // 8-byte signature, then the IHDR chunk: length(4) "IHDR"(4) width(4) height(4).
  if (b.length < 24 || b.toString("ascii", 12, 16) !== "IHDR") return undefined;
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

function jpegSize(b: Buffer): [number, number] | undefined {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Start-of-frame markers carry the size; 0xC4, 0xC8 and 0xCC share the range but are not frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return undefined;
}

function webpSize(b: Buffer): [number, number] | undefined {
  if (b.length < 30) return undefined;
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (chunk === "VP8L") {
    const bits = b.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
  }
  if (chunk === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  return undefined;
}

// A file that stops in the middle is refused too: its header can be fine while the picture is not.
function complete(kind: ImageKind, b: Buffer): boolean {
  if (kind === "png") return b.length >= 20 && b.toString("ascii", b.length - 8, b.length - 4) === "IEND";
  if (kind === "jpeg") {
    let end = b.length;
    while (end > 2 && b[end - 1] === 0) end--;
    return b[end - 2] === 0xff && b[end - 1] === 0xd9;
  }
  return b.length >= 12 && b.readUInt32LE(4) + 8 <= b.length;
}

// PNG, JPEG or WebP only. Anything else (a renamed script, an SVG with embedded code, a GIF) is refused.
export function imageInfo(data: Buffer): ImageInfo {
  let kind: ImageKind | undefined;
  let size: [number, number] | undefined;
  if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    kind = "png";
    size = pngSize(data);
  } else if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    kind = "jpeg";
    size = jpegSize(data);
  } else if (data.length > 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    kind = "webp";
    size = webpSize(data);
  }
  if (!kind || !size || !size[0] || !size[1]) throw new Error("That is not a PNG, JPEG or WebP picture (or its header is damaged).");
  if (!complete(kind, data)) throw new Error(`That ${kind.toUpperCase()} file is cut short, so it is not a whole picture.`);
  return { kind, mime: MIME_OF[kind], width: size[0], height: size[1], bytes: data.length, sha256: sha256(data) };
}
