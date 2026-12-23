import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchPodcastFeed,
  listMyPodcasts,
  searchPodcasts,
  subscribePodcast,
  unsubscribePodcast,
} from "../api/client";
import {
  PodcastFeedPreview,
  PodcastSearchResult,
  SavedPodcast,
} from "../types";
import { computeRssPodcastId, normalizeRssUrl } from "../utils/hash";
import {
  getCachedSubscriptions,
  saveCachedSubscriptions,
} from "../utils/storage";

interface SubscriptionsViewProps {
  userId: string;
  onSubscriptionsChanged?: () => void;
}

export function SubscriptionsView({
  userId,
  onSubscriptionsChanged,
}: SubscriptionsViewProps) {
  const initialCached = useMemo(
    () => getCachedSubscriptions(userId),
    [userId]
  );
  const [subscriptions, setSubscriptions] = useState<SavedPodcast[]>(
    () => initialCached ?? []
  );
  const [loadingSubs, setLoadingSubs] = useState(() => initialCached === null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<PodcastSearchResult[]>([]);
  const [searchTouched, setSearchTouched] = useState(false);

  const [rssUrl, setRssUrl] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [rssPreview, setRssPreview] = useState<{
    podcastId: string;
    feed: PodcastFeedPreview;
  } | null>(null);

  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const searchSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const items = await listMyPodcasts(50);
        if (active) {
          setSubscriptions(items);
          saveCachedSubscriptions(userId, items);
        }
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to load subscriptions."
          );
        }
      } finally {
        if (active) setLoadingSubs(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [userId]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 3) {
      setSearchResults([]);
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
          setSearchResults(results);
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

  const subscribedById = useMemo(() => {
    const map = new Map<string, SavedPodcast>();
    for (const sub of subscriptions) {
      map.set(sub.podcast_id, sub);
    }
    return map;
  }, [subscriptions]);

  async function handleSubscribe(
    podcastId: string,
    payload: {
      title: string;
      author?: string;
      description?: string;
      image_url: string;
      rss_url: string;
      source: "podcastindex" | "itunes" | "rss";
    }
  ) {
    setBusyIds((prev) => ({ ...prev, [podcastId]: true }));
    setError(null);
    try {
      const saved = await subscribePodcast(podcastId, payload);
      setSubscriptions((prev) => {
        const filtered = prev.filter((p) => p.podcast_id !== saved.podcast_id);
        const next = [saved, ...filtered];
        saveCachedSubscriptions(userId, next);
        return next;
      });
      onSubscriptionsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to subscribe.");
    } finally {
      setBusyIds((prev) => ({ ...prev, [podcastId]: false }));
    }
  }

  async function handleUnsubscribe(podcastId: string) {
    setBusyIds((prev) => ({ ...prev, [podcastId]: true }));
    setError(null);
    try {
      await unsubscribePodcast(podcastId);
      setSubscriptions((prev) => {
        const next = prev.filter((p) => p.podcast_id !== podcastId);
        saveCachedSubscriptions(userId, next);
        return next;
      });
      onSubscriptionsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to unsubscribe.");
    } finally {
      setBusyIds((prev) => ({ ...prev, [podcastId]: false }));
    }
  }

  async function handleRssPreview(e: FormEvent) {
    e.preventDefault();
    const raw = rssUrl.trim();
    if (!raw) return;

    setPreviewLoading(true);
    setError(null);
    setRssPreview(null);

    try {
      const normalized = normalizeRssUrl(raw);
      const [podcastId, feed] = await Promise.all([
        computeRssPodcastId(normalized),
        fetchPodcastFeed(normalized, 10),
      ]);
      setRssPreview({ podcastId, feed });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not load RSS feed. Verify the URL and try again."
      );
    } finally {
      setPreviewLoading(false);
    }
  }

  return (
    <div className="stack">
      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}

      <section
        ref={searchSectionRef}
        className={`card stack search-section ${
          searchFocused || query.trim().length > 0 ? "search-section-active" : ""
        }`}
      >
        <div className="section-header">
          <h2 className="section-title">Search podcasts</h2>
          {query.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setQuery("");
                setSearchResults([]);
                setSearchTouched(false);
              }}
            >
              Clear
            </button>
          )}
        </div>
        <div className="search-input-wrap">
          <input
            type="search"
            placeholder="Type 3+ characters to search podcasts..."
            value={query}
            onFocus={() => {
              setSearchFocused(true);
              searchSectionRef.current?.scrollIntoView({
                block: "start",
                behavior: "smooth",
              });
            }}
            onBlur={() => setSearchFocused(false)}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search podcasts"
          />
        </div>

        {query.trim().length > 0 && query.trim().length < 3 && (
          <p className="muted detail-hint">
            Type at least 3 characters for suggestions...
          </p>
        )}

        {searching && <p className="muted">Searching...</p>}

        {!searching && searchTouched && query.trim().length >= 3 && searchResults.length === 0 && (
          <p className="muted">No podcasts matched &ldquo;{query.trim()}&rdquo;.</p>
        )}

        {searchResults.length > 0 && (
          <div className="list search-suggestions">
            {searchResults.map((result) => {
              const isSubscribed = subscribedById.has(result.podcast_id);
              const isBusy = Boolean(busyIds[result.podcast_id]);

              return (
                <div key={result.podcast_id} className="sub-row">
                  <img
                    src={result.image_url}
                    alt=""
                    className="artwork-sm"
                    loading="lazy"
                  />
                  <div className="sub-meta">
                    <div className="sub-title">{result.title}</div>
                    {result.author && (
                      <div className="muted sub-author">{result.author}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm ${
                      isSubscribed ? "btn-secondary" : "btn-primary"
                    }`}
                    disabled={isBusy}
                    onClick={() =>
                      isSubscribed
                        ? void handleUnsubscribe(result.podcast_id)
                        : void handleSubscribe(result.podcast_id, {
                            title: result.title,
                            author: result.author,
                            description: result.description,
                            image_url: result.image_url,
                            rss_url: result.rss_url,
                            source: result.source,
                          })
                    }
                  >
                    {isBusy
                      ? "..."
                      : isSubscribed
                        ? "Unsubscribe"
                        : "Subscribe"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 className="section-title">Add by RSS URL</h2>
        <form onSubmit={handleRssPreview} className="inline-form">
          <input
            type="url"
            required
            placeholder="https://example.com/feed.xml"
            value={rssUrl}
            onChange={(e) => setRssUrl(e.target.value)}
            disabled={previewLoading}
            aria-label="RSS feed URL"
          />
          <button
            type="submit"
            className="btn btn-secondary"
            disabled={previewLoading}
          >
            {previewLoading ? "Loading..." : "Preview"}
          </button>
        </form>

        {rssPreview && (
          <div className="preview-box stack">
            <div className="sub-row">
              <img
                src={rssPreview.feed.image_url}
                alt=""
                className="artwork-sm"
              />
              <div className="sub-meta">
                <div className="sub-title">{rssPreview.feed.title}</div>
                <div className="muted sub-author">
                  {rssPreview.feed.author
                    ? `${rssPreview.feed.author} · `
                    : ""}
                  {rssPreview.feed.episodes.length} recent episodes
                </div>
              </div>
              {(() => {
                const pid = rssPreview.podcastId;
                const isSub = subscribedById.has(pid);
                const isBusy = Boolean(busyIds[pid]);
                return (
                  <button
                    type="button"
                    className={`btn btn-sm ${
                      isSub ? "btn-secondary" : "btn-primary"
                    }`}
                    disabled={isBusy}
                    onClick={() =>
                      isSub
                        ? void handleUnsubscribe(pid)
                        : void handleSubscribe(pid, {
                            title: rssPreview.feed.title,
                            author: rssPreview.feed.author,
                            description: rssPreview.feed.description,
                            image_url: rssPreview.feed.image_url,
                            rss_url: rssPreview.feed.rss_url,
                            source: "rss",
                          })
                    }
                  >
                    {isBusy ? "..." : isSub ? "Unsubscribe" : "Subscribe"}
                  </button>
                );
              })()}
            </div>
            {rssPreview.feed.episodes.slice(0, 3).map((ep) => (
              <div key={ep.raw_guid} className="preview-ep">
                {ep.title}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card stack">
        <div className="section-header">
          <h2 className="section-title">Subscribed ({subscriptions.length})</h2>
        </div>

        {loadingSubs ? (
          <p className="muted">Loading subscriptions...</p>
        ) : subscriptions.length === 0 ? (
          <p className="muted">No subscribed podcasts yet.</p>
        ) : (
          <div className="list">
            {subscriptions.map((sub) => {
              const isBusy = Boolean(busyIds[sub.podcast_id]);
              return (
                <div key={sub.podcast_id} className="sub-row">
                  <img
                    src={sub.image_url}
                    alt=""
                    className="artwork-sm"
                    loading="lazy"
                  />
                  <div className="sub-meta">
                    <div className="sub-title">{sub.title}</div>
                    {sub.author && (
                      <div className="muted sub-author">{sub.author}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={isBusy}
                    onClick={() => void handleUnsubscribe(sub.podcast_id)}
                  >
                    {isBusy ? "..." : "Unsubscribe"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
