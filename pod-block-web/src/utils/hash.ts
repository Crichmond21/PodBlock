export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await window.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Matches backend `computeDeterministicEpisodeId(podcastId, rawGuid)`:
 * sha256("${podcastId.trim()}::${rawGuid.trim()}").slice(0, 32)
 */
export async function computeEpisodeId(
  podcastId: string,
  rawGuid: string
): Promise<string> {
  const hash = await sha256Hex(`${podcastId.trim()}::${rawGuid.trim()}`);
  return hash.slice(0, 32);
}

export function normalizeRssUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.pathname !== "/" && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  }
  return parsed.toString();
}

export async function computeRssPodcastId(rssUrl: string): Promise<string> {
  const normalized = normalizeRssUrl(rssUrl);
  const hash = await sha256Hex(normalized);
  return `rss_${hash.slice(0, 16)}`;
}
