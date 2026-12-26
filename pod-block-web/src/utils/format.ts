import { EpisodeSummary } from "../types";

export function formatProcessingLabel(record: EpisodeSummary): string {
  const stageMap: Record<string, string> = {
    Pending: "Queued",
    Processing: "Preparing",
    Transcribing: "Transcribing",
    Succeess: "Transcribed",
    ExtractingAds: "Detecting ads",
    AdsExtracted: "Ads detected",
    RemovingAds: "Cutting ads",
  };
  const stage = stageMap[record.status] ?? "Processing";
  if (record.chunk_count != null && record.chunk_count > 0) {
    return `${stage} · ${record.completed_chunks}/${record.chunk_count}`;
  }
  return stage;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatAdsRemoved(
  adsRemovedSeconds: number | null | undefined,
  adCount: number | null | undefined
): string {
  const parts: string[] = [];
  if (adsRemovedSeconds != null && Number.isFinite(adsRemovedSeconds) && adsRemovedSeconds > 0) {
    const mins = Math.floor(adsRemovedSeconds / 60);
    const secs = Math.round(adsRemovedSeconds % 60);
    if (mins > 0) {
      parts.push(secs > 0 ? `${mins}m ${secs}s ads cut` : `${mins}m ads cut`);
    } else {
      parts.push(`${secs}s ads cut`);
    }
  } else if (adCount != null && adCount === 0) {
    parts.push("0 ads");
  }
  if (adCount != null && adCount > 0 && parts.length === 0) {
    parts.push(`${adCount} ${adCount === 1 ? "ad" : "ads"} cut`);
  }
  return parts.join(" · ");
}

export function formatRelativeDate(isoDate: string): string {
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return "";

  const date = new Date(ms);
  const diffMs = Date.now() - ms;
  if (diffMs < 0 && diffMs > -5 * 60_000) return "Just now";
  const diffMins = Math.floor(diffMs / 60_000);
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = Math.floor(diffMs / 86_400_000);

  if (diffMins < 1 && diffMs >= 0) return "Just now";
  if (diffMins < 60 && diffMs >= 0) return `${diffMins}m ago`;
  if (diffHours < 24 && diffMs >= 0) return `${diffHours}h ago`;
  if (diffDays < 7 && diffMs >= 0) return `${diffDays}d ago`;

  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
}

export function formatLocalTime(isoDate: string): string {
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function stripHtml(html: string): string {
  if (!html) return "";
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function formatShowNotes(html: string): string {
  if (!html) return "";
  return decodeHtmlEntities(
    html
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
