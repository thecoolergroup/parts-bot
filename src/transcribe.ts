// Voice notes -> text. Uses Deepgram's speech-to-text API when DEEPGRAM_API_KEY is set.
// Technicians can always use their phone keyboard's dictation instead, which needs no setup.

import fs from "node:fs";
import { config } from "./config.js";
import { mediaPath, type SavedMedia } from "./media.js";

export function transcriptionEnabled(): boolean {
  return Boolean(config.deepgramApiKey);
}

// Words technicians say that general speech recognition tends to miss.
const KEYTERMS = ["capacitor", "contactor", "condenser", "air handler", "compressor", "TXV", "MFD", "R410A", "R454B", "Trane", "Rheem", "Ruud", "Goodman", "Lennox", "Carrier"];

export async function transcribe(media: SavedMedia, fetchFn: typeof fetch = fetch): Promise<string> {
  if (!transcriptionEnabled()) throw new Error("Voice notes are not set up (DEEPGRAM_API_KEY missing).");
  const params = new URLSearchParams({ model: "nova-3", smart_format: "true", language: "en-US" });
  for (const term of KEYTERMS) params.append("keyterm", term);
  const audio = fs.readFileSync(mediaPath(media.file));
  const res = await fetchFn(`https://api.deepgram.com/v1/listen?${params}`, {
    method: "POST",
    headers: { Authorization: `Token ${config.deepgramApiKey}`, "Content-Type": media.contentType },
    body: audio,
  });
  if (!res.ok) throw new Error(`Transcription failed (${res.status})`);
  const json = (await res.json()) as {
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
  };
  return json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? "";
}
