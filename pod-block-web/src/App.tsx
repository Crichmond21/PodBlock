import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getMe, setUnauthorizedListener } from "./api/client";
import { clearTokens, getValidIdToken } from "./api/cognito";
import { AdminView } from "./components/AdminView";
import { AudioPlayerBar } from "./components/AudioPlayerBar";
import { EpisodeDetailModal } from "./components/EpisodeDetailModal";
import { EpisodeFeed } from "./components/EpisodeFeed";
import { LoginView } from "./components/LoginView";
import { SubscriptionsView } from "./components/SubscriptionsView";
import {
  AudioVariant,
  FeedEpisodeItem,
  MeResponse,
  PlayerTrack,
} from "./types";
import {
  clearCachedMe,
  getCachedMe,
  getLastPlayedTrack,
  getStoredTheme,
  getSystemTheme,
  saveCachedMe,
  saveLastPlayedTrack,
  setStoredTheme,
  ThemePreference,
} from "./utils/storage";

type Tab = "feed" | "subscriptions" | "admin";

interface AccessBlockedState {
  code?: string;
  message: string;
}

export function App() {
  const [manualTheme, setManualTheme] = useState<ThemePreference | null>(() =>
    getStoredTheme()
  );
  const [systemTheme, setSystemTheme] = useState<ThemePreference>(() =>
    getSystemTheme()
  );

  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [accessBlocked, setAccessBlocked] =
    useState<AccessBlockedState | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>("feed");
  const [subscriptionsVersion, setSubscriptionsVersion] = useState(0);
  const [feedItems, setFeedItems] = useState<FeedEpisodeItem[]>([]);
  const [detailEpisodeId, setDetailEpisodeId] = useState<string | null>(null);
  const [fallbackDetailItem, setFallbackDetailItem] =
    useState<FeedEpisodeItem | null>(null);
  const [actionBusyMap, setActionBusyMap] = useState<Record<string, boolean>>(
    {}
  );
  const processFnRef = useRef<((item: FeedEpisodeItem) => Promise<void>) | null>(
    null
  );

  const [currentTrack, setCurrentTrack] = useState<PlayerTrack | null>(null);
  const [playSignal, setPlaySignal] = useState(0);
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const [seekRequest, setSeekRequest] = useState<{
    seq: number;
    seconds: number;
  } | null>(null);
  const seekSeqRef = useRef(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const restoredTrackForUserRef = useRef<string | null>(null);

  const effectiveTheme = manualTheme ?? systemTheme;

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.style.colorScheme = effectiveTheme;
    const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (colorSchemeMeta) {
      colorSchemeMeta.setAttribute("content", effectiveTheme);
    }
    const themeColor = effectiveTheme === "dark" ? "#0f1115" : "#fafafa";
    document
      .querySelectorAll('meta[name="theme-color"]')
      .forEach((meta) => meta.setAttribute("content", themeColor));
  }, [effectiveTheme]);

  const handleSignOut = useCallback(() => {
    clearTokens();
    clearCachedMe();
    setAuthenticated(false);
    setMe(null);
    setAccessBlocked(null);
    setBootstrapError(null);
    setCurrentTrack(null);
    setDetailEpisodeId(null);
    setFallbackDetailItem(null);
    setPlayerExpanded(false);
    setIsPlaying(false);
    restoredTrackForUserRef.current = null;
    setTab("feed");
  }, []);

  useEffect(() => {
    setUnauthorizedListener(handleSignOut);
    return () => setUnauthorizedListener(null);
  }, [handleSignOut]);

  const loadSession = useCallback(async () => {
    const cachedProfile = getCachedMe();
    if (!cachedProfile) {
      setCheckingAuth(true);
    }
    setAccessBlocked(null);
    setBootstrapError(null);

    try {
      const token = await getValidIdToken(false);
      if (!token) {
        clearCachedMe();
        setAuthenticated(false);
        setMe(null);
        return;
      }

      setAuthenticated(true);
      if (cachedProfile) {
        setMe(cachedProfile);
        setCheckingAuth(false);
      }

      const profile = await getMe();
      setMe(profile);
      saveCachedMe(profile);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          clearCachedMe();
          setAuthenticated(false);
          setMe(null);
        } else if (err.status === 403) {
          clearCachedMe();
          setAccessBlocked({
            code: err.code,
            message: err.message,
          });
        } else if (!cachedProfile) {
          setBootstrapError(err.message);
        }
      } else if (!cachedProfile) {
        setBootstrapError(
          err instanceof Error ? err.message : "Failed to verify session."
        );
      }
    } finally {
      setCheckingAuth(false);
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  function toggleTheme() {
    const next: ThemePreference = effectiveTheme === "dark" ? "light" : "dark";
    setManualTheme(next);
    setStoredTheme(next);
  }

  const handlePlayTrack = useCallback(
    (track: PlayerTrack, seekToSeconds?: number) => {
      setCurrentTrack(track);
      setPlaySignal((s) => s + 1);
      if (seekToSeconds !== undefined) {
        seekSeqRef.current += 1;
        setSeekRequest({ seq: seekSeqRef.current, seconds: seekToSeconds });
      }
    },
    []
  );

  const handleSwitchVariant = useCallback(
    (variant: AudioVariant, seekToSeconds?: number) => {
      setCurrentTrack((prev) => {
        if (!prev) return prev;
        if (variant === "clean" && prev.has_clean_audio === false) {
          return prev;
        }
        const matched = feedItems.find(
          (entry) => entry.episode_id === prev.episode_id
        );
        return {
          ...prev,
          variant,
          duration_seconds:
            variant === "clean"
              ? (matched?.record?.clean_audio_duration_seconds ??
                  prev.duration_seconds)
              : null,
        };
      });
      if (seekToSeconds !== undefined) {
        seekSeqRef.current += 1;
        setSeekRequest({ seq: seekSeqRef.current, seconds: seekToSeconds });
      }
    },
    [feedItems]
  );

  const handleSelectEpisode = useCallback((item: FeedEpisodeItem) => {
    setDetailEpisodeId(item.episode_id);
    setFallbackDetailItem(item);
  }, []);

  const handleOpenCurrentTrackDetails = useCallback(() => {
    if (!currentTrack) return;
    const found = feedItems.find(
      (entry) => entry.episode_id === currentTrack.episode_id
    );
    if (found) {
      setDetailEpisodeId(found.episode_id);
      setFallbackDetailItem(found);
      return;
    }
    setDetailEpisodeId(currentTrack.episode_id);
    setFallbackDetailItem({
      episode_id: currentTrack.episode_id,
      raw_guid: currentTrack.episode_id,
      podcast_id: currentTrack.podcast_id,
      podcast_title: currentTrack.podcast_title,
      podcast_image_url: currentTrack.podcast_image_url,
      title: currentTrack.title,
      description: "",
      date_published: new Date().toISOString(),
      mp3_rss_link: currentTrack.mp3_rss_link ?? "",
      record: null,
    });
  }, [currentTrack, feedItems]);

  const registerProcessFn = useCallback(
    (fn: (item: FeedEpisodeItem) => Promise<void>) => {
      processFnRef.current = fn;
    },
    []
  );

  const activeDetailItem = detailEpisodeId
    ? (feedItems.find((entry) => entry.episode_id === detailEpisodeId) ??
        fallbackDetailItem)
    : null;

  useEffect(() => {
    if (!me?.user_id) return;
    if (restoredTrackForUserRef.current === me.user_id) return;
    restoredTrackForUserRef.current = me.user_id;
    setCurrentTrack((prev) => prev ?? getLastPlayedTrack(me.user_id));
  }, [me?.user_id]);

  useEffect(() => {
    if (!me?.user_id || restoredTrackForUserRef.current !== me.user_id) return;
    saveLastPlayedTrack(me.user_id, currentTrack);
  }, [currentTrack, me?.user_id]);

  const hasOpenOverlay = Boolean(activeDetailItem) || playerExpanded;
  useEffect(() => {
    if (!hasOpenOverlay) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [hasOpenOverlay]);

  const themeButtonLabel = effectiveTheme === "dark" ? "Light" : "Dark";

  if (checkingAuth) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">PodBlock</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleTheme}
          >
            {themeButtonLabel}
          </button>
        </header>
        <div className="card empty-state">
          <p className="muted">Checking session...</p>
        </div>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">PodBlock</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleTheme}
          >
            {themeButtonLabel}
          </button>
        </header>
        <LoginView onAuthenticated={() => void loadSession()} />
      </div>
    );
  }

  if (accessBlocked) {
    const title =
      accessBlocked.code === "ACCESS_REVOKED"
        ? "Access revoked"
        : "Invite required";

    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">PodBlock</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleTheme}
          >
            {themeButtonLabel}
          </button>
        </header>
        <div className="auth-container">
          <div className="card auth-card stack">
            <h1 className="section-title">{title}</h1>
            <p className="muted">{accessBlocked.message}</p>
            <div className="row-between">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void loadSession()}
              >
                Retry
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleSignOut}
              >
                Sign out
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (bootstrapError || !me) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">PodBlock</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleTheme}
          >
            {themeButtonLabel}
          </button>
        </header>
        <div className="card stack">
          <p className="error-text">
            {bootstrapError || "Unable to load user profile."}
          </p>
          <div className="row-between">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void loadSession()}
            >
              Retry
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleSignOut}
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`app-shell ${currentTrack ? "has-player" : ""}`}>
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">PodBlock</span>
          <span className="user-email muted">{me.email}</span>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleTheme}
            aria-label={`Switch to ${themeButtonLabel.toLowerCase()} mode`}
          >
            {themeButtonLabel}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleSignOut}
          >
            Sign out
          </button>
        </div>
      </header>

      <nav className="tabs" aria-label="Primary">
        <button
          type="button"
          className={`tab ${tab === "feed" ? "tab-active" : ""}`}
          onClick={() => setTab("feed")}
        >
          Feed
        </button>
        <button
          type="button"
          className={`tab ${tab === "subscriptions" ? "tab-active" : ""}`}
          onClick={() => setTab("subscriptions")}
        >
          Subscriptions
        </button>
        {me.role === "admin" && (
          <button
            type="button"
            className={`tab ${tab === "admin" ? "tab-active" : ""}`}
            onClick={() => setTab("admin")}
          >
            Admin
          </button>
        )}
      </nav>

      <main className="main-content">
        <div className={tab === "feed" ? "" : "tab-panel-hidden"}>
          <EpisodeFeed
            userId={me.user_id}
            subscriptionsVersion={subscriptionsVersion}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onPlayTrack={handlePlayTrack}
            onSelectEpisode={handleSelectEpisode}
            onItemsSync={setFeedItems}
            onProcessRef={registerProcessFn}
            onActionBusyChange={setActionBusyMap}
            onGoToSubscriptions={() => setTab("subscriptions")}
          />
        </div>
        <div className={tab === "subscriptions" ? "" : "tab-panel-hidden"}>
          <SubscriptionsView
            userId={me.user_id}
            onSubscriptionsChanged={() =>
              setSubscriptionsVersion((v) => v + 1)
            }
          />
        </div>
        {tab === "admin" && me.role === "admin" && <AdminView me={me} />}
      </main>

      <EpisodeDetailModal
        item={activeDetailItem}
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        isAdmin={me.role === "admin"}
        actionBusy={
          activeDetailItem
            ? Boolean(actionBusyMap[activeDetailItem.episode_id])
            : false
        }
        onClose={() => {
          setDetailEpisodeId(null);
          setFallbackDetailItem(null);
        }}
        onPlayTrack={handlePlayTrack}
        onSwitchVariant={handleSwitchVariant}
        onProcess={(item) => {
          void processFnRef.current?.(item);
        }}
      />

      <AudioPlayerBar
        track={currentTrack}
        playSignal={playSignal}
        seekRequest={seekRequest}
        expanded={playerExpanded}
        onExpandedChange={setPlayerExpanded}
        onPlayingChange={setIsPlaying}
        onSwitchVariant={(variant) => handleSwitchVariant(variant)}
        onOpenDetails={handleOpenCurrentTrackDetails}
      />
    </div>
  );
}

export default App;
