// Photos and voice notes uploaded from the app, stored on the server's disk.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export interface SavedMedia {
  file: string; // file name inside the media directory
  contentType: string;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
};

export const MEDIA_TYPES: Record<string, string> = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));

/** "audio/webm;codecs=opus" -> "audio/webm" */
export function baseType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

export function saveMedia(data: Buffer, contentType: string): SavedMedia {
  fs.mkdirSync(config.mediaDir, { recursive: true });
  const type = baseType(contentType);
  const ext = EXTENSIONS[type] ?? "bin";
  const file = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(config.mediaDir, file), data);
  return { file, contentType: type };
}

export function mediaPath(file: string): string {
  return path.join(config.mediaDir, path.basename(file));
}
