import { FormEvent, useEffect, useMemo, useState } from "react";
import {
  fetchPodcastFeed,
  listMyPodcasts,
  subscribePodcast,
  unsubscribePodcast,
} from "../api/client";
import { PodcastFeedPreview, SavedPodcast } from "../types";
import { computeRssPodcastId, normalizeRssUrl } from "../utils/hash";
import {
  getCachedSubscriptions,
  saveCachedSubscriptions,
} from "../utils/storage";
import { UnifiedSearchPodcastTarget } from "./UnifiedSearch";

interface SubscriptionsViewProps {
  userId: string;
  subscriptionsVersion: number;
  onSubscriptionsSync?: (subs: SavedPodcast[]) => void;
  onSubscriptionsChanged?: (nextSubs?: SavedPodcast[]) => void;
  onOpenPodcast?: (podcast: UnifiedSearchPodcastTarget) => void;
}

export function SubscriptionsView({
  userId,
  subscriptionsVersion,
  onSubscriptionsSync,
  onSubscriptionsChanged,
  onOpenPodcast,
}: SubscriptionsViewProps) {
  const initialCached = useMemo(
    () => getCachedSubscriptions(userId),
    [userId]
  );
  const [subscriptions, setSubscriptions] = useState<SavedPodcast[]>(
    () => initialCached ?? []
  );
  const [loadingSubs, setLoadingSubs] = useState(() => initialCached === null);

  const [rssUrl, setRssUrl] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [rssPreview, setRssPreview] = useState<{
    podcastId: string;
    feed: PodcastFeedPreview;
  } | null>(null);

  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const items = await listMyPodcasts(50);
        if (active) {
          setSubscriptions(items);
          saveCachedSubscriptions(userId, items);
          onSubscriptionsSync?.(items);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, subscriptionsVersion]);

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
      const next = [
        saved,
        ...subscriptions.filter((p) => p.podcast_id !== saved.podcast_id),
      ];
      setSubscriptions(next);
      saveCachedSubscriptions(userId, next);
      onSubscriptionsChanged?.(next);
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
      const next = subscriptions.filter((p) => p.podcast_id !== podcastId);
      setSubscriptions(next);
      saveCachedSubscriptions(userId, next);
      onSubscriptionsChanged?.(next);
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
          <p className="muted">
            No subscribed podcasts yet. Use the search bar above to find shows.
          </p>
        ) : (
          <div className="list">
            {subscriptions.map((sub) => {
              const isBusy = Boolean(busyIds[sub.podcast_id]);
              return (
                <div
                  key={sub.podcast_id}
                  className="sub-row search-episode-row"
                  onClick={() =>
                    onOpenPodcast?.({
                      podcast_id: sub.podcast_id,
                      title: sub.title,
                      author: sub.author,
                      description: sub.description,
                      image_url: sub.image_url,
                      rss_url: sub.rss_url,
                      source: sub.source,
                    })
                  }
                >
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
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleUnsubscribe(sub.podcast_id);
                    }}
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
