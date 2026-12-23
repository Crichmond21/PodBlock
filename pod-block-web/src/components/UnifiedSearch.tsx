import { useEffect, useMemo, useRef, useState } from "react";
import {
  fetchPodcastFeed,
  listPodcastEpisodes,
  searchPodcasts,
  subscribePodcast,
  unsubscribePodcast,
} from "../api/client";
import {
  EpisodeSummary,
  FeedEpisodeItem,
  IN_PROGRESS_STATUSES,
  PlayerTrack,
  PodcastSearchResult,
  SavedPodcast,
} from "../types";
import {
  formatDuration,
  formatProcessingLabel,
  formatRelativeDate,
  stripHtml,
} from "../utils/format";
import {
  computeEpisodeId,
  computeRssPodcastId,
  normalizeRssUrl,
} from "../utils/hash";
import { saveCachedSubscriptions } from "../utils/storage";

export interface UnifiedSearchPodcastTarget {
  podcast_id: string;
  title: string;
  author?: string;
  description?: string;
  image_url: string;
  rss_url: string;
  source: "podcastindex" | "itunes" | "rss";
}

interface UnifiedSearchProps {
  userId: string;
  active: boolean;
  feedItems: FeedEpisodeItem[];
  subscriptions: SavedPodcast[];
  selectedPodcast: UnifiedSearchPodcastTarget | null;
  currentTrack: PlayerTrack | null;
  isPlaying: boolean;
  actionBusyMap: Record<string, boolean>;
  onActiveChange: (active: boolean) => void;
  onSelectPodcast: (podcast: UnifiedSearchPodcastTarget | null) => void;
  onSubscriptionsUpdated: (nextSubs: SavedPodcast[]) => void;
  onPlayTrack: (track: PlayerTrack) => void;
  onSelectEpisode: (item: FeedEpisodeItem) => void;
  onProcess: (item: FeedEpisodeItem) => void;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+/i.test(value.trim());
}

export function UnifiedSearch({
  userId,
  active,
  feedItems,
  subscriptions,
  selectedPodcast,
  currentTrack,
  isPlaying,
  actionBusyMap,
  onActiveChange,
  onSelectPodcast,
  onSubscriptionsUpdated,
  onPlayTrack,
  onSelectEpisode,
  onProcess,
}: UnifiedSearchProps) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [podcastResults, setPodcastResults] = useState<PodcastSearchResult[]>(
    []
  );
  const [searchTouched, setSearchTouched] = useState(false);
  const [rssLoading, setRssLoading] = useState(false);
  const [busySubIds, setBusySubIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const [podcastEpisodes, setPodcastEpisodes] = useState<FeedEpisodeItem[]>([]);
  const [loadingPodcastEpisodes, setLoadingPodcastEpisodes] = useState(false);
  const [podcastEpisodesError, setPodcastEpisodesError] = useState<
    string | null
  >(null);

  const [subscribedCatalog, setSubscribedCatalog] = useState<FeedEpisodeItem[]>(
    []
  );
  const [indexingCatalog, setIndexingCatalog] = useState(false);
  const indexedSubsKeyRef = useRef<string>("");

  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!active && query) {
      setQuery("");
      setPodcastResults([]);
      setSearchTouched(false);
      setError(null);
      inputRef.current?.blur();
    }
  }, [active, query]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 3 || isHttpUrl(trimmed)) {
      setPodcastResults([]);
      setSearching(false);
      setSearchTouched(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      setError(null);
      try {
        const results = await searchPodcasts(trimmed);
        if (!cancelled) {
          setPodcastResults(results);
          setSearchTouched(true);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Podcast search failed."
          );
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  useEffect(() => {
    if (!selectedPodcast) {
      setPodcastEpisodes([]);
      setPodcastEpisodesError(null);
      setLoadingPodcastEpisodes(false);
      return;
    }

    let cancelled = false;
    setLoadingPodcastEpisodes(true);
    setPodcastEpisodesError(null);

    (async () => {
      try {
        const [feed, records] = await Promise.all([
          fetchPodcastFeed(selectedPodcast.rss_url, 50),
          listPodcastEpisodes(selectedPodcast.podcast_id, 50).catch(
            () => [] as EpisodeSummary[]
          ),
        ]);
        if (cancelled) return;

        const recordById = new Map<string, EpisodeSummary>();
        for (const rec of records) {
          recordById.set(rec.episode_id, rec);
        }

        const built = await Promise.all(
          feed.episodes.map(async (ep) => {
            const episodeId = await computeEpisodeId(
              selectedPodcast.podcast_id,
              ep.raw_guid
            );
            const feedMatch = feedItems.find(
              (f) => f.episode_id === episodeId
            );
            return {
              episode_id: episodeId,
              raw_guid: ep.raw_guid,
              podcast_id: selectedPodcast.podcast_id,
              podcast_title: selectedPodcast.title,
              podcast_image_url:
                selectedPodcast.image_url || feed.image_url || "",
              title: ep.title,
              description: ep.description,
              date_published: ep.date_published,
              mp3_rss_link: ep.mp3_rss_link,
              record: recordById.get(episodeId) ?? feedMatch?.record ?? null,
            } satisfies FeedEpisodeItem;
          })
        );

        if (!cancelled) {
          setPodcastEpisodes(built);
        }
      } catch (err) {
        if (!cancelled) {
          setPodcastEpisodesError(
            err instanceof Error
              ? err.message
              : "Could not load episodes for this podcast."
          );
        }
      } finally {
        if (!cancelled) setLoadingPodcastEpisodes(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [feedItems, selectedPodcast]);

  const subsCatalogKey = useMemo(
    () =>
      `${userId}:${subscriptions
        .map((s) => s.podcast_id)
        .sort()
        .join(",")}`,
    [subscriptions, userId]
  );

  useEffect(() => {
    if (!active || subscriptions.length === 0) return;
    if (indexedSubsKeyRef.current === subsCatalogKey) return;

    let cancelled = false;
    setIndexingCatalog(true);

    (async () => {
      try {
        const perShow = await Promise.all(
          subscriptions.map(async (sub) => {
            try {
              const [feed, records] = await Promise.all([
                fetchPodcastFeed(sub.rss_url, 50),
                listPodcastEpisodes(sub.podcast_id, 50).catch(
                  () => [] as EpisodeSummary[]
                ),
              ]);
              const recordById = new Map<string, EpisodeSummary>();
              for (const rec of records) {
                recordById.set(rec.episode_id, rec);
              }
              return await Promise.all(
                feed.episodes.map(async (ep) => {
                  const episodeId = await computeEpisodeId(
                    sub.podcast_id,
                    ep.raw_guid
                  );
                  return {
                    episode_id: episodeId,
                    raw_guid: ep.raw_guid,
                    podcast_id: sub.podcast_id,
                    podcast_title: sub.title,
                    podcast_image_url: sub.image_url || feed.image_url || "",
                    title: ep.title,
                    description: ep.description,
                    date_published: ep.date_published,
                    mp3_rss_link: ep.mp3_rss_link,
                    record: recordById.get(episodeId) ?? null,
                  } satisfies FeedEpisodeItem;
                })
              );
            } catch {
              return [] as FeedEpisodeItem[];
            }
          })
        );

        if (!cancelled) {
          indexedSubsKeyRef.current = subsCatalogKey;
          setSubscribedCatalog(perShow.flat());
        }
      } finally {
        if (!cancelled) setIndexingCatalog(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [active, subsCatalogKey, subscriptions]);

  const subscribedById = useMemo(() => {
    const map = new Map<string, SavedPodcast>();
    for (const sub of subscriptions) {
      map.set(sub.podcast_id, sub);
    }
    return map;
  }, [subscriptions]);

  const normalizedQuery = query.trim().toLowerCase();

  const searchableSubscribedEpisodes = useMemo(() => {
    const byId = new Map<string, FeedEpisodeItem>();
    for (const item of subscribedCatalog) {
      byId.set(item.episode_id, item);
    }
    for (const item of feedItems) {
      byId.set(item.episode_id, item);
    }
    return Array.from(byId.values()).sort((a, b) => {
      const aMs = Date.parse(a.date_published) || 0;
      const bMs = Date.parse(b.date_published) || 0;
      return bMs - aMs;
    });
  }, [feedItems, subscribedCatalog]);

  const matchingEpisodes = useMemo(() => {
    if (!normalizedQuery || isHttpUrl(normalizedQuery)) return [];
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    return searchableSubscribedEpisodes
      .filter((item) => {
        const haystack = `${item.title} ${item.podcast_title} ${stripHtml(
          item.description
        )}`.toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      })
      .slice(0, 30);
  }, [normalizedQuery, searchableSubscribedEpisodes]);

  const matchingPodcasts = useMemo<UnifiedSearchPodcastTarget[]>(() => {
    if (!normalizedQuery || isHttpUrl(normalizedQuery)) return [];

    const seen = new Set<string>();
    const combined: UnifiedSearchPodcastTarget[] = [];
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);

    for (const sub of subscriptions) {
      const hay = `${sub.title} ${sub.author ?? ""}`.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        seen.add(sub.podcast_id);
        combined.push({
          podcast_id: sub.podcast_id,
          title: sub.title,
          author: sub.author,
          description: sub.description,
          image_url: sub.image_url,
          rss_url: sub.rss_url,
          source: sub.source,
        });
      }
    }

    for (const res of podcastResults) {
      if (seen.has(res.podcast_id)) continue;
      seen.add(res.podcast_id);
      combined.push({
        podcast_id: res.podcast_id,
        title: res.title,
        author: res.author,
        description: res.description,
        image_url: res.image_url,
        rss_url: res.rss_url,
        source: res.source,
      });
    }

    return combined;
  }, [normalizedQuery, podcastResults, subscriptions]);

  const filteredSelectedEpisodes = useMemo(() => {
    if (!normalizedQuery || isHttpUrl(normalizedQuery)) return podcastEpisodes;
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    const matching = podcastEpisodes.filter((ep) => {
      const hay = `${ep.title} ${stripHtml(ep.description)}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
    return matching.length > 0 ? matching : podcastEpisodes;
  }, [normalizedQuery, podcastEpisodes]);

  async function handleToggleSubscribe(target: UnifiedSearchPodcastTarget) {
    const isSub = subscribedById.has(target.podcast_id);
    setBusySubIds((prev) => ({ ...prev, [target.podcast_id]: true }));
    setError(null);
    try {
      if (isSub) {
        await unsubscribePodcast(target.podcast_id);
        const next = subscriptions.filter(
          (p) => p.podcast_id !== target.podcast_id
        );
        saveCachedSubscriptions(userId, next);
        onSubscriptionsUpdated(next);
      } else {
        const saved = await subscribePodcast(target.podcast_id, {
          title: target.title,
          author: target.author,
          description: target.description,
          image_url: target.image_url,
          rss_url: target.rss_url,
          source: target.source,
        });
        const next = [
          saved,
          ...subscriptions.filter((p) => p.podcast_id !== saved.podcast_id),
        ];
        saveCachedSubscriptions(userId, next);
        onSubscriptionsUpdated(next);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update subscription."
      );
    } finally {
      setBusySubIds((prev) => ({ ...prev, [target.podcast_id]: false }));
    }
  }

  async function handleLoadRssQuery() {
    const raw = query.trim();
    if (!isHttpUrl(raw)) return;
    setRssLoading(true);
    setError(null);
    try {
      const normalized = normalizeRssUrl(raw);
      const [podcastId, feed] = await Promise.all([
        computeRssPodcastId(normalized),
        fetchPodcastFeed(normalized, 25),
      ]);
      onSelectPodcast({
        podcast_id: podcastId,
        title: feed.title,
        author: feed.author,
        description: feed.description,
        image_url: feed.image_url,
        rss_url: feed.rss_url,
        source: "rss",
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not load RSS feed. Check the URL and try again."
      );
    } finally {
      setRssLoading(false);
    }
  }

  function renderEpisodeRow(item: FeedEpisodeItem) {
    const rec = item.record;
    const status = rec?.status ?? "NotStarted";
    const isReady = status === "Completed";
    const isProcessing = rec !== null && IN_PROGRESS_STATUSES.has(rec.status);
    const isFailed = status === "Error" || status === "Cancelled";
    const isBusy = Boolean(actionBusyMap[item.episode_id]);
    const isCurrent = currentTrack?.episode_id === item.episode_id;

    return (
      <div
        key={item.episode_id}
        className="sub-row search-episode-row"
        onClick={() => onSelectEpisode(item)}
      >
        <img
          src={item.podcast_image_url}
          alt=""
          className="artwork-sm"
          loading="lazy"
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
        <div className="sub-meta">
          <div className="sub-title">{item.title}</div>
          <div className="muted sub-author">
            {item.podcast_title}
            {item.date_published
              ? ` · ${formatRelativeDate(item.date_published)}`
              : ""}
            {isReady && rec?.clean_audio_duration_seconds
              ? ` · ${formatDuration(rec.clean_audio_duration_seconds)}`
              : isProcessing && rec
                ? ` · ${formatProcessingLabel(rec)}`
                : isFailed
                  ? " · Failed"
                  : ""}
          </div>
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
                  duration_seconds: rec?.clean_audio_duration_seconds ?? null,
                  variant: isCurrent ? currentTrack.variant : "clean",
                  mp3_rss_link: item.mp3_rss_link,
                  has_clean_audio: true,
                })
              }
            >
              {isCurrent && isPlaying ? "Playing" : isCurrent ? "Paused" : "Play"}
            </button>
          )}
          {!isReady && !isProcessing && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isBusy}
              onClick={() => onProcess(item)}
            >
              {isBusy ? "..." : isFailed ? "Retry" : "Process"}
            </button>
          )}
        </div>
      </div>
    );
  }

  const showPanel = active || normalizedQuery.length > 0 || Boolean(selectedPodcast);

  return (
    <section
      ref={containerRef}
      className={`card stack unified-search ${
        showPanel ? "unified-search-active" : ""
      }`}
    >
      <div className="search-input-row">
        <input
          ref={inputRef}
          type="search"
          placeholder="Search podcasts, episodes, or paste RSS URL..."
          value={query}
          onFocus={() => {
            onActiveChange(true);
            containerRef.current?.scrollIntoView({
              block: "start",
              behavior: "smooth",
            });
          }}
          onChange={(e) => {
            if (!active) onActiveChange(true);
            setQuery(e.target.value);
          }}
          aria-label="Search podcasts and episodes"
        />
        {(showPanel || query.length > 0) && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setQuery("");
              setPodcastResults([]);
              setSearchTouched(false);
              onSelectPodcast(null);
              onActiveChange(false);
              inputRef.current?.blur();
            }}
          >
            Close
          </button>
        )}
      </div>

      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}

      {showPanel && selectedPodcast && (
        <div className="stack search-panel">
          <div className="row-between">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onSelectPodcast(null)}
            >
              &larr; Search results
            </button>
            <button
              type="button"
              className={`btn btn-sm ${
                subscribedById.has(selectedPodcast.podcast_id)
                  ? "btn-secondary"
                  : "btn-primary"
              }`}
              disabled={Boolean(busySubIds[selectedPodcast.podcast_id])}
              onClick={() => void handleToggleSubscribe(selectedPodcast)}
            >
              {busySubIds[selectedPodcast.podcast_id]
                ? "..."
                : subscribedById.has(selectedPodcast.podcast_id)
                  ? "Unsubscribe"
                  : "Subscribe"}
            </button>
          </div>

          <div className="sub-row">
            <img
              src={selectedPodcast.image_url}
              alt=""
              className="artwork-sm"
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
            <div className="sub-meta">
              <div className="sub-title">{selectedPodcast.title}</div>
              {selectedPodcast.author && (
                <div className="muted sub-author">{selectedPodcast.author}</div>
              )}
            </div>
          </div>

          {loadingPodcastEpisodes && (
            <p className="muted detail-hint">Loading episodes...</p>
          )}
          {podcastEpisodesError && (
            <p className="error-text detail-hint">{podcastEpisodesError}</p>
          )}
          {!loadingPodcastEpisodes && filteredSelectedEpisodes.length > 0 && (
            <div className="list search-suggestions">
              {filteredSelectedEpisodes.map(renderEpisodeRow)}
            </div>
          )}
        </div>
      )}

      {showPanel && !selectedPodcast && (
        <div className="stack search-panel">
          {isHttpUrl(query) ? (
            <div className="row-between">
              <span className="muted detail-hint">RSS feed URL detected</span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={rssLoading}
                onClick={() => void handleLoadRssQuery()}
              >
                {rssLoading ? "Loading..." : "Load RSS feed"}
              </button>
            </div>
          ) : normalizedQuery.length === 0 ? (
            <p className="muted detail-hint">
              Search episodes across your subscribed podcasts
              {searchableSubscribedEpisodes.length > 0
                ? ` (${searchableSubscribedEpisodes.length} loaded)`
                : ""}
              , or type 3+ characters to find podcasts.
              {indexingCatalog ? " Loading older episodes..." : ""}
            </p>
          ) : (
            <div className="stack search-suggestions">
              {matchingEpisodes.length > 0 && (
                <div className="stack">
                  <div className="search-group-title muted">
                    Subscribed Episodes ({matchingEpisodes.length}
                    {indexingCatalog ? " · loading older..." : ""})
                  </div>
                  <div className="list">
                    {matchingEpisodes.map(renderEpisodeRow)}
                  </div>
                </div>
              )}

              {normalizedQuery.length > 0 && normalizedQuery.length < 3 && (
                <p className="muted detail-hint">
                  Type 3+ characters to search the full podcast directory...
                </p>
              )}

              {searching && <p className="muted detail-hint">Searching podcasts...</p>}

              {matchingPodcasts.length > 0 && (
                <div className="stack">
                  <div className="search-group-title muted">
                    Podcasts ({matchingPodcasts.length})
                  </div>
                  <div className="list">
                    {matchingPodcasts.map((podcast) => {
                      const isSub = subscribedById.has(podcast.podcast_id);
                      const isBusy = Boolean(busySubIds[podcast.podcast_id]);

                      return (
                        <div
                          key={podcast.podcast_id}
                          className="sub-row search-episode-row"
                          onClick={() => onSelectPodcast(podcast)}
                        >
                          <img
                            src={podcast.image_url}
                            alt=""
                            className="artwork-sm"
                            loading="lazy"
                            onError={(e) => {
                              e.currentTarget.style.display = "none";
                            }}
                          />
                          <div className="sub-meta">
                            <div className="sub-title">{podcast.title}</div>
                            <div className="muted sub-author">
                              {podcast.author ? `${podcast.author} · ` : ""}
                              {isSub ? "Subscribed · Tap for episodes" : "Tap for episodes"}
                            </div>
                          </div>
                          <button
                            type="button"
                            className={`btn btn-sm ${
                              isSub ? "btn-secondary" : "btn-primary"
                            }`}
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleSubscribe(podcast);
                            }}
                          >
                            {isBusy ? "..." : isSub ? "Unsubscribe" : "Subscribe"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {!searching &&
                matchingEpisodes.length === 0 &&
                matchingPodcasts.length === 0 &&
                (normalizedQuery.length < 3 || searchTouched) && (
                  <p className="muted detail-hint">
                    No episodes or podcasts matched &ldquo;{query.trim()}&rdquo;.
                  </p>
                )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
