import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  getMyFeed,
  listPodcastEpisodes,
  processEpisode,
} from "../api/client";
import {
  EpisodeSummary,
  FeedEpisodeItem,
  IN_PROGRESS_STATUSES,
  PlayerTrack,
  SavedPodcast,
} from "../types";
import {
  formatAdsRemoved,
  formatDuration,
  formatRelativeDate,
  stripHtml,
} from "../utils/format";
import {
  getAutoQueuedIdsForToday,
  getCachedFeedItems,
  getCachedSubscriptions,
  getSavedPlaybackPosition,
  markAutoQueuedIdsForToday,
  saveCachedFeedItems,
  saveCachedSubscriptions,
} from "../utils/storage";

interface EpisodeFeedProps {
  userId: string;
  subscriptionsVersion: number;
  currentTrack: PlayerTrack | null;
  isPlaying: boolean;
  onPlayTrack: (track: PlayerTrack) => void;
  onSelectEpisode: (item: FeedEpisodeItem) => void;
  onItemsSync?: (items: FeedEpisodeItem[]) => void;
  onProcessRef?: (fn: (item: FeedEpisodeItem) => Promise<void>) => void;
  onActionBusyChange?: (busy: Record<string, boolean>) => void;
  onGoToSubscriptions: () => void;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const AUTO_QUEUE_MAX_PER_LOAD = 5;
const AUTO_QUEUE_SPACING_MS = 200;
const POLL_INTERVAL_MS = 12_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatProcessingLabel(record: EpisodeSummary): string {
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

export function EpisodeFeed({
  userId,
  subscriptionsVersion,
  currentTrack,
  isPlaying,
  onPlayTrack,
  onSelectEpisode,
  onItemsSync,
  onProcessRef,
  onActionBusyChange,
  onGoToSubscriptions,
}: EpisodeFeedProps) {
  const initialCachedSubs = useMemo(
    () => getCachedSubscriptions(userId),
    [userId]
  );
  const initialCachedItems = useMemo(
    () => getCachedFeedItems(userId),
    [userId]
  );

  const [items, setItems] = useState<FeedEpisodeItem[]>(
    () => initialCachedItems ?? []
  );
  const [subscriptions, setSubscriptions] = useState<SavedPodcast[]>(
    () => initialCachedSubs ?? []
  );
  const [loading, setLoading] = useState(
    () => initialCachedItems === null && initialCachedSubs === null
  );
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [actionBusy, setActionBusy] = useState<Record<string, boolean>>({});
  const [rateLimitNotice, setRateLimitNotice] = useState<string | null>(null);

  const autoQueueRanRef = useRef(false);
  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onItemsSync?.(items);
    if (items.length > 0) {
      saveCachedFeedItems(userId, items);
    }
  }, [items, onItemsSync, userId]);

  useEffect(() => {
    autoQueueRanRef.current = false;
  }, [subscriptionsVersion, userId]);

  useEffect(() => {
    onActionBusyChange?.(actionBusy);
  }, [actionBusy, onActionBusyChange]);

  const runAutoQueue = useCallback(
    async (feedItems: FeedEpisodeItem[]) => {
      const alreadyQueuedToday = getAutoQueuedIdsForToday(userId);
    const now = Date.now();
    const seenPodcasts = new Set<string>();
    const candidates: FeedEpisodeItem[] = [];

    for (const item of feedItems) {
      if (candidates.length >= AUTO_QUEUE_MAX_PER_LOAD) break;

      const isUnprocessed =
        item.record === null || item.record.status === "NotStarted";
      if (!isUnprocessed) continue;
      if (seenPodcasts.has(item.podcast_id)) continue;
      if (alreadyQueuedToday.has(item.episode_id)) continue;

      const publishedMs = Date.parse(item.date_published);
      if (Number.isNaN(publishedMs) || now - publishedMs > SEVEN_DAYS_MS) {
        continue;
      }

      seenPodcasts.add(item.podcast_id);
      candidates.push(item);
    }

    if (candidates.length === 0) return;

    const queuedIds: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      if (!mountedRef.current) break;
      const item = candidates[i];
      if (i > 0) {
        await sleep(AUTO_QUEUE_SPACING_MS);
      }
      if (!mountedRef.current) break;

      try {
        const summary = await processEpisode({
          podcast_id: item.podcast_id,
          podcast_title: item.podcast_title,
          raw_guid: item.raw_guid,
          title: item.title,
          description: item.description,
          date_published: item.date_published,
          mp3_rss_link: item.mp3_rss_link,
        });
        queuedIds.push(item.episode_id);
        if (mountedRef.current) {
          setItems((prev) =>
            prev.map((entry) =>
              entry.episode_id === item.episode_id
                ? { ...entry, record: summary }
                : entry
            )
          );
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 429) {
          if (mountedRef.current) {
            setRateLimitNotice(err.message);
          }
          break;
        }
      }
    }

    if (queuedIds.length > 0) {
      markAutoQueuedIdsForToday(userId, queuedIds);
    }
  }, [userId]);

  const loadFeed = useCallback(
    async (isManualRefresh = false) => {
      const gen = ++loadGenRef.current;
      if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setSyncing(true);
        if (items.length === 0 && subscriptions.length === 0) {
          setLoading(true);
        }
      }
      setError(null);
      setWarnings([]);

      try {
        const res = await getMyFeed(10);
        if (!mountedRef.current || loadGenRef.current !== gen) return;

        setSubscriptions(res.subscriptions);
        saveCachedSubscriptions(userId, res.subscriptions);
        setItems(res.items);
        saveCachedFeedItems(userId, res.items);
        setWarnings(res.warnings);

        if (!autoQueueRanRef.current && res.items.length > 0) {
          autoQueueRanRef.current = true;
          void runAutoQueue(res.items);
        }
      } catch (err) {
        if (!mountedRef.current || loadGenRef.current !== gen) return;
        setError(
          err instanceof Error ? err.message : "Failed to load episode feed."
        );
      } finally {
        if (mountedRef.current && loadGenRef.current === gen) {
          setLoading(false);
          setRefreshing(false);
          setSyncing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runAutoQueue, userId]
  );

  useEffect(() => {
    void loadFeed(false);
  }, [loadFeed, subscriptionsVersion]);

  const activePodcastIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (item.record && IN_PROGRESS_STATUSES.has(item.record.status)) {
        ids.add(item.podcast_id);
      }
    }
    return Array.from(ids);
  }, [items]);

  const pollActiveShows = useCallback(async () => {
    if (activePodcastIds.length === 0) return;
    if (document.visibilityState !== "visible") return;

    const results = await Promise.allSettled(
      activePodcastIds.map((pid) => listPodcastEpisodes(pid, 50))
    );

    if (!mountedRef.current) return;

    const recordMap = new Map<string, EpisodeSummary>();
    for (const res of results) {
      if (res.status === "fulfilled") {
        for (const rec of res.value) {
          recordMap.set(rec.episode_id, rec);
        }
      }
    }

    if (recordMap.size === 0) return;

    setItems((prev) =>
      prev.map((item) => {
        const updated = recordMap.get(item.episode_id);
        return updated ? { ...item, record: updated } : item;
      })
    );
  }, [activePodcastIds]);

  useEffect(() => {
    if (activePodcastIds.length === 0) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void pollActiveShows();
      }
    }, POLL_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void pollActiveShows();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [activePodcastIds, pollActiveShows]);

  const handleProcess = useCallback(async (item: FeedEpisodeItem) => {
    setActionBusy((prev) => ({ ...prev, [item.episode_id]: true }));
    setRateLimitNotice(null);

    try {
      const summary = await processEpisode({
        podcast_id: item.podcast_id,
        podcast_title: item.podcast_title,
        raw_guid: item.raw_guid,
        title: item.title,
        description: item.description,
        date_published: item.date_published,
        mp3_rss_link: item.mp3_rss_link,
      });

      setItems((prev) =>
        prev.map((entry) =>
          entry.episode_id === item.episode_id
            ? { ...entry, record: summary }
            : entry
        )
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setRateLimitNotice(err.message);
      } else {
        setError(
          err instanceof Error ? err.message : "Failed to queue episode."
        );
      }
    } finally {
      setActionBusy((prev) => ({ ...prev, [item.episode_id]: false }));
    }
  }, []);

  useEffect(() => {
    onProcessRef?.(handleProcess);
  }, [handleProcess, onProcessRef]);

  if (loading) {
    return (
      <div className="card empty-state">
        <p className="muted">Loading your episodes...</p>
      </div>
    );
  }

  if (subscriptions.length === 0 && !error) {
    return (
      <div className="card empty-state stack">
        <p>You aren&apos;t subscribed to any podcasts yet.</p>
        <div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onGoToSubscriptions}
          >
            Find podcasts
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="section-header">
        <h2 className="section-title">
          Episodes
          {(activePodcastIds.length > 0 || syncing) && (
            <span className="muted-inline">
              {activePodcastIds.length > 0 ? " · updating" : " · syncing"}
            </span>
          )}
        </h2>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void loadFeed(true)}
          disabled={refreshing}
        >
          {refreshing ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {rateLimitNotice && (
        <div className="banner banner-info">{rateLimitNotice}</div>
      )}
      {warnings.map((w, idx) => (
        <div key={idx} className="banner banner-info">
          {w}
        </div>
      ))}

      {items.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No recent episodes found for your podcasts.</p>
        </div>
      ) : (
        <div className="list">
          {items.map((item) => {
            const rec = item.record;
            const status = rec?.status ?? "NotStarted";
            const isReady = status === "Completed";
            const isProcessing =
              rec !== null && IN_PROGRESS_STATUSES.has(rec.status);
            const isFailed = status === "Error" || status === "Cancelled";
            const isBusy = Boolean(actionBusy[item.episode_id]);
            const isCurrent = currentTrack?.episode_id === item.episode_id;

            const adsText = isReady
              ? formatAdsRemoved(rec?.ads_removed_seconds, rec?.ad_count)
              : "";
            const savedPosSec = isReady
              ? getSavedPlaybackPosition(
                  item.episode_id,
                  isCurrent ? currentTrack.variant : "clean"
                )
              : 0;
            const totalCleanSec = rec?.clean_audio_duration_seconds ?? null;
            const remainingLabel =
              isReady &&
              savedPosSec > 30 &&
              totalCleanSec !== null &&
              totalCleanSec - savedPosSec > 15
                ? `${formatDuration(totalCleanSec - savedPosSec)} left`
                : null;
            const descText = stripHtml(item.description);

            return (
              <article
                key={item.episode_id}
                className="card episode-card episode-card-clickable"
                onClick={() => onSelectEpisode(item)}
              >
                <div className="episode-top">
                  <div className="artwork-box">
                    <img
                      src={item.podcast_image_url}
                      alt=""
                      className="artwork-sm"
                      loading="lazy"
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
                    <h3 className="episode-title">{item.title}</h3>
                  </div>
                </div>

                {descText && <p className="episode-desc">{descText}</p>}

                <div className="episode-footer">
                  <div className="status-group">
                    {isReady && (
                      <>
                        <span className="badge badge-ready">Ready</span>
                        <span className="meta-stat">
                          {remainingLabel ??
                            formatDuration(rec?.clean_audio_duration_seconds)}
                        </span>
                        {adsText && (
                          <span className="meta-stat muted">{adsText}</span>
                        )}
                      </>
                    )}
                    {isProcessing && rec && (
                      <span className="badge badge-processing">
                        {formatProcessingLabel(rec)}
                      </span>
                    )}
                    {isFailed && (
                      <>
                        <span className="badge badge-error">Failed</span>
                        {rec?.error_message && (
                          <span className="meta-stat error-text">
                            {rec.error_message}
                          </span>
                        )}
                      </>
                    )}
                    {!isReady && !isProcessing && !isFailed && (
                      <span className="badge badge-neutral">Unprocessed</span>
                    )}
                  </div>

                  <div
                    className="episode-actions"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {isReady && (
                      <button
                        type="button"
                        className={`btn btn-sm ${
                          isCurrent ? "btn-primary" : "btn-secondary"
                        }`}
                        onClick={() =>
                          onPlayTrack({
                            episode_id: item.episode_id,
                            podcast_id: item.podcast_id,
                            podcast_title: item.podcast_title,
                            podcast_image_url: item.podcast_image_url,
                            title: item.title,
                            duration_seconds:
                              rec?.clean_audio_duration_seconds ?? null,
                            variant: isCurrent ? currentTrack.variant : "clean",
                            mp3_rss_link: item.mp3_rss_link,
                            has_clean_audio: true,
                          })
                        }
                      >
                        {isCurrent && isPlaying
                          ? currentTrack.variant === "original"
                            ? "Playing (Unedited)"
                            : "Playing"
                          : isCurrent
                            ? currentTrack.variant === "original"
                              ? "Paused (Unedited)"
                              : "Paused"
                            : "Play"}
                      </button>
                    )}
                    {isFailed && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleProcess(item)}
                      >
                        {isBusy ? "Retrying..." : "Retry"}
                      </button>
                    )}
                    {!isReady && !isProcessing && !isFailed && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleProcess(item)}
                      >
                        {isBusy ? "Queuing..." : "Process"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onSelectEpisode(item)}
                    >
                      Details
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
