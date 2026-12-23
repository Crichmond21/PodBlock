import { useEffect, useState } from "react";
import { getEpisodeDetail } from "../api/client";
import {
  AdInterval,
  AudioVariant,
  EpisodeDetail,
  EpisodeTransactionStatus,
  FeedEpisodeItem,
  IN_PROGRESS_STATUSES,
  PlayerTrack,
} from "../types";
import {
  formatAdsRemoved,
  formatDuration,
  formatRelativeDate,
  formatShowNotes,
} from "../utils/format";

interface EpisodeDetailModalProps {
  item: FeedEpisodeItem | null;
  currentTrack: PlayerTrack | null;
  isPlaying: boolean;
  actionBusy: boolean;
  onClose: () => void;
  onPlayTrack: (track: PlayerTrack, seekToSeconds?: number) => void;
  onSwitchVariant: (variant: AudioVariant, seekToSeconds?: number) => void;
  onProcess: (item: FeedEpisodeItem) => void;
}

const AD_TYPE_LABELS: Record<AdInterval["adType"], string> = {
  host_read: "Host read",
  dynamic_insertion: "Dynamic ad",
  promo: "Promo",
  sponsor_mention: "Sponsor mention",
  unknown: "Ad break",
};

function formatStatusName(status: string): string {
  const map: Record<string, string> = {
    NotStarted: "Unprocessed",
    Pending: "Queued",
    Processing: "Downloading & chunking",
    Transcribing: "Transcribing",
    Succeess: "Transcript ready",
    ExtractingAds: "Detecting ads",
    AdsExtracted: "Ads identified",
    RemovingAds: "Stitching clean audio",
    Completed: "Ready (Ad-Free)",
    Error: "Failed",
    Cancelled: "Cancelled",
  };
  return map[status] ?? status;
}

export function EpisodeDetailModal({
  item,
  currentTrack,
  isPlaying,
  actionBusy,
  onClose,
  onPlayTrack,
  onSwitchVariant,
  onProcess,
}: EpisodeDetailModalProps) {
  const [detail, setDetail] = useState<EpisodeDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selectedVariant, setSelectedVariant] = useState<AudioVariant>("clean");

  const status = (detail?.status ??
    item?.record?.status ??
    "NotStarted") as EpisodeTransactionStatus;
  const hasCleanAudio = status === "Completed";

  useEffect(() => {
    if (!item) {
      setDetail(null);
      setDetailError(null);
      return;
    }

    const isSameTrack = currentTrack?.episode_id === item.episode_id;
    const defaultVariant: AudioVariant = isSameTrack
      ? currentTrack.variant
      : item.record?.status === "Completed"
        ? "clean"
        : "original";
    setSelectedVariant(defaultVariant);

    if (!item.record) {
      setDetail(null);
      setLoadingDetail(false);
      setDetailError(null);
      return;
    }

    let cancelled = false;
    setLoadingDetail(true);
    setDetailError(null);

    getEpisodeDetail(item.episode_id)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(
            err instanceof Error ? err.message : "Could not load episode details."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });

    return () => {
      cancelled = true;
    };
  }, [item?.episode_id, item?.record?.status, item?.record?.updated_at]);

  useEffect(() => {
    if (!item) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", handleKey);
    };
  }, [item, onClose]);

  if (!item) return null;

  const summary = detail ?? item.record;
  const isCurrentEpisode = currentTrack?.episode_id === item.episode_id;
  const isCurrentVariantPlaying =
    isCurrentEpisode && currentTrack?.variant === selectedVariant;

  const activeIsProcessing =
    summary !== null && IN_PROGRESS_STATUSES.has(summary.status);
  const isFailed = status === "Error" || status === "Cancelled";
  const adsRemovedText = hasCleanAudio
    ? formatAdsRemoved(
        summary?.ads_removed_seconds,
        detail?.ad_intervals?.length ?? summary?.ad_count
      )
    : "";
  const fullNotes = formatShowNotes(detail?.description || item.description);
  const adIntervals = detail?.ad_intervals ?? null;

  function buildTrack(variant: AudioVariant): PlayerTrack {
    return {
      episode_id: item!.episode_id,
      podcast_id: item!.podcast_id,
      podcast_title: item!.podcast_title,
      podcast_image_url: item!.podcast_image_url,
      title: item!.title,
      duration_seconds:
        variant === "clean" ? (summary?.clean_audio_duration_seconds ?? null) : null,
      variant,
      mp3_rss_link: detail?.mp3_rss_link || item!.mp3_rss_link,
      has_clean_audio: hasCleanAudio,
    };
  }

  function handleSelectVariant(variant: AudioVariant) {
    if (variant === "clean" && !hasCleanAudio) return;
    setSelectedVariant(variant);
    if (isCurrentEpisode) {
      onSwitchVariant(variant);
    }
  }

  function handlePlayClick() {
    onPlayTrack(buildTrack(selectedVariant));
  }

  function handleJumpToAdInterval(startSeconds: number) {
    setSelectedVariant("original");
    if (isCurrentEpisode) {
      onSwitchVariant("original", startSeconds);
    } else {
      onPlayTrack(buildTrack("original"), startSeconds);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="detail-modal-title"
      >
        <div className="modal-header">
          <span className="section-title">Episode Details</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="Close episode details"
          >
            Close
          </button>
        </div>

        <div className="modal-body stack">
          <div className="episode-top">
            <div className="artwork-box artwork-md-box">
              <img
                src={item.podcast_image_url}
                alt=""
                className="artwork-sm"
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            </div>
            <div className="episode-meta">
              <div className="episode-show-row">
                <span className="episode-show">{item.podcast_title}</span>
                <span className="muted-dot">·</span>
                <span className="muted-date">
                  {formatRelativeDate(item.date_published)}
                </span>
              </div>
              <h2 id="detail-modal-title" className="detail-title">
                {item.title}
              </h2>
            </div>
          </div>

          <div className="detail-section stack">
            <div className="row-between">
              <span className="field-label">Audio Version</span>
              <div className="segmented" role="group" aria-label="Audio version">
                <button
                  type="button"
                  className={`seg-btn ${
                    selectedVariant === "clean" ? "seg-btn-active" : ""
                  }`}
                  disabled={!hasCleanAudio}
                  onClick={() => handleSelectVariant("clean")}
                >
                  Ad-Free
                </button>
                <button
                  type="button"
                  className={`seg-btn ${
                    selectedVariant === "original" ? "seg-btn-active" : ""
                  }`}
                  onClick={() => handleSelectVariant("original")}
                >
                  Unedited
                </button>
              </div>
            </div>

            {!hasCleanAudio && selectedVariant === "original" && (
              <p className="muted detail-hint">
                Ad-free audio isn&apos;t ready yet — playing or previewing the
                unedited episode directly.
              </p>
            )}

            <div className="detail-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={handlePlayClick}
              >
                {isCurrentVariantPlaying && isPlaying
                  ? `Pause ${selectedVariant === "clean" ? "Ad-Free" : "Unedited"}`
                  : isCurrentVariantPlaying
                    ? `Resume ${selectedVariant === "clean" ? "Ad-Free" : "Unedited"}`
                    : `Play ${selectedVariant === "clean" ? "Ad-Free" : "Unedited"}`}
              </button>

              {(!hasCleanAudio && !activeIsProcessing) && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={actionBusy}
                  onClick={() => onProcess(item)}
                >
                  {actionBusy
                    ? "Queuing..."
                    : isFailed
                      ? "Retry Ad Removal"
                      : "Remove Ads"}
                </button>
              )}
            </div>
          </div>

          <div className="detail-section stack">
            <span className="field-label">Processing Status</span>
            <div className="status-group">
              <span
                className={`badge ${
                  hasCleanAudio
                    ? "badge-ready"
                    : activeIsProcessing
                      ? "badge-processing"
                      : isFailed
                        ? "badge-error"
                        : "badge-neutral"
                }`}
              >
                {formatStatusName(status)}
              </span>
              {summary?.chunk_count != null && summary.chunk_count > 0 && (
                <span className="meta-stat muted">
                  Chunks: {summary.completed_chunks}/{summary.chunk_count}
                </span>
              )}
              {hasCleanAudio && summary?.clean_audio_duration_seconds != null && (
                <span className="meta-stat">
                  Clean: {formatDuration(summary.clean_audio_duration_seconds)}
                </span>
              )}
              {adsRemovedText && (
                <span className="meta-stat muted">{adsRemovedText}</span>
              )}
            </div>
            {detail?.ad_extraction_model && (
              <p className="muted detail-hint">
                Model: {detail.ad_extraction_model}
              </p>
            )}
            {isFailed && summary?.error_message && (
              <div className="banner banner-error">{summary.error_message}</div>
            )}
          </div>

          {item.record && (
            <div className="detail-section stack">
              <div className="row-between">
                <span className="field-label">
                  Ad Intervals Removed
                  {adIntervals ? ` (${adIntervals.length})` : ""}
                </span>
                {loadingDetail && <span className="muted meta-stat">Loading...</span>}
              </div>

              {detailError && (
                <p className="error-text detail-hint">{detailError}</p>
              )}

              {!loadingDetail && adIntervals && adIntervals.length === 0 && (
                <p className="muted detail-hint">
                  No advertisements were detected in this episode.
                </p>
              )}

              {adIntervals && adIntervals.length > 0 && (
                <div className="ad-list">
                  {adIntervals.map((ad, idx) => {
                    const sponsorLabel =
                      ad.sponsor && ad.sponsor !== "N/A" ? ad.sponsor : null;
                    const cutLength = Math.max(
                      1,
                      Math.round(ad.endSeconds - ad.startSeconds)
                    );
                    return (
                      <div key={idx} className="ad-row">
                        <div className="row-between">
                          <div className="ad-time-group">
                            <span className="ad-time">
                              {formatDuration(ad.startSeconds)} –{" "}
                              {formatDuration(ad.endSeconds)}
                            </span>
                            <span className="muted meta-stat">
                              ({cutLength}s)
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleJumpToAdInterval(ad.startSeconds)}
                          >
                            Listen (Unedited)
                          </button>
                        </div>
                        <div className="ad-tags">
                          <span className="badge badge-neutral">
                            {AD_TYPE_LABELS[ad.adType] ?? ad.adType}
                          </span>
                          {sponsorLabel && (
                            <span className="badge badge-neutral">
                              {sponsorLabel}
                            </span>
                          )}
                          <span className="muted meta-stat">
                            {ad.confidence} confidence
                          </span>
                        </div>
                        {ad.reason && <p className="ad-reason">{ad.reason}</p>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="detail-section stack">
            <span className="field-label">Description</span>
            <p className="detail-description">
              {fullNotes || "No description provided."}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
