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
  UnifiedSearch,
  UnifiedSearchPodcastTarget,
} from "./components/UnifiedSearch";
import {
  AudioVariant,
  FeedEpisodeItem,
  MeResponse,
  PlayerTrack,
  SavedPodcast,
} from "./types";
import {
  clearCachedMe,
  getCachedMe,
  getCachedSubscriptions,
  getLastPlayedTrack,
  getStoredTheme,
  getSystemTheme,
  saveCachedMe,
  saveLastPlayedTrack,
  setStoredTheme,
  ThemePreference,
} from "./utils/storage";

type Tab = "feed" | "subscriptions" | "admin";

interface NavSnapshot {
  podblock: true;
  stepId: number;
  tab: Tab;
  searchActive: boolean;
  selectedPodcast: UnifiedSearchPodcastTarget | null;
  playerExpanded: boolean;
  detailEpisodeId: string | null;
}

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
  const [subscriptions, setSubscriptions] = useState<SavedPodcast[]>([]);
  const [feedItems, setFeedItems] = useState<FeedEpisodeItem[]>([]);
  const [searchActive, setSearchActive] = useState(false);
  const [selectedSearchPodcast, setSelectedSearchPodcast] =
    useState<UnifiedSearchPodcastTarget | null>(null);
  const [detailEpisodeId, setDetailEpisodeId] = useState<string | null>(null);
  const [fallbackDetailItem, setFallbackDetailItem] =
    useState<FeedEpisodeItem | null>(null);
  const [actionBusyMap, setActionBusyMap] = useState<Record<string, boolean>>(
    {}
  );
  const processFnRef = useRef<((item: FeedEpisodeItem) => Promise<void>) | null>(
    null
  );
  const detailItemCacheRef = useRef<Map<string, FeedEpisodeItem>>(new Map());
  const nextStepIdRef = useRef(1);
  const navStackRef = useRef<NavSnapshot[]>([
    {
      podblock: true,
      stepId: 0,
      tab: "feed",
      searchActive: false,
      selectedPodcast: null,
      playerExpanded: false,
      detailEpisodeId: null,
    },
  ]);
  const historyInitializedRef = useRef(false);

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

  const applyNavSnapshot = useCallback((snap: NavSnapshot) => {
    setTab(snap.tab);
    setSearchActive(snap.searchActive);
    setSelectedSearchPodcast(snap.selectedPodcast);
    setPlayerExpanded(snap.playerExpanded);
    setDetailEpisodeId(snap.detailEpisodeId);
    if (snap.detailEpisodeId) {
      setFallbackDetailItem(
        detailItemCacheRef.current.get(snap.detailEpisodeId) ?? null
      );
    } else {
      setFallbackDetailItem(null);
    }
  }, []);

  const currentNavSnapshot = useCallback(
    (): NavSnapshot =>
      navStackRef.current[navStackRef.current.length - 1] ?? {
        podblock: true,
        stepId: 0,
        tab: "feed",
        searchActive: false,
        selectedPodcast: null,
        playerExpanded: false,
        detailEpisodeId: null,
      },
    []
  );

  const pushNav = useCallback(
    (partial: Omit<NavSnapshot, "podblock" | "stepId">) => {
      const next: NavSnapshot = {
        podblock: true,
        stepId: nextStepIdRef.current++,
        ...partial,
      };
      navStackRef.current = [...navStackRef.current, next];
      applyNavSnapshot(next);
      window.history.pushState(next, "");
    },
    [applyNavSnapshot]
  );

  const replaceNav = useCallback(
    (partial: Omit<NavSnapshot, "podblock" | "stepId">) => {
      const cur = currentNavSnapshot();
      const next: NavSnapshot = {
        podblock: true,
        stepId: cur.stepId,
        ...partial,
      };
      navStackRef.current = [
        ...navStackRef.current.slice(0, -1),
        next,
      ];
      applyNavSnapshot(next);
      window.history.replaceState(next, "");
    },
    [applyNavSnapshot, currentNavSnapshot]
  );

  const popToNavMatch = useCallback(
    (
      predicate: (snap: NavSnapshot) => boolean,
      fallback: Omit<NavSnapshot, "podblock" | "stepId">
    ) => {
      const stack = navStackRef.current;
      for (let i = stack.length - 2; i >= 0; i--) {
        if (predicate(stack[i])) {
          const steps = stack.length - 1 - i;
          window.history.go(-steps);
          return;
        }
      }
      replaceNav(fallback);
    },
    [replaceNav]
  );

  useEffect(() => {
    if (!authenticated || accessBlocked || !me) return;

    if (!historyInitializedRef.current) {
      historyInitializedRef.current = true;
      const root: NavSnapshot = {
        podblock: true,
        stepId: 0,
        tab: "feed",
        searchActive: false,
        selectedPodcast: null,
        playerExpanded: false,
        detailEpisodeId: null,
      };
      navStackRef.current = [root];
      window.history.replaceState(root, "");
    }

    const onPopState = (event: PopStateEvent) => {
      const state = event.state as Partial<NavSnapshot> | null;
      if (state && state.podblock) {
        const idx = navStackRef.current.findIndex(
          (entry) => entry.stepId === state.stepId
        );
        if (idx >= 0) {
          navStackRef.current = navStackRef.current.slice(0, idx + 1);
        } else {
          navStackRef.current = [
            {
              podblock: true,
              stepId: typeof state.stepId === "number" ? state.stepId : 0,
              tab: state.tab ?? "feed",
              searchActive: Boolean(state.searchActive),
              selectedPodcast: state.selectedPodcast ?? null,
              playerExpanded: Boolean(state.playerExpanded),
              detailEpisodeId: state.detailEpisodeId ?? null,
            },
          ];
        }
        applyNavSnapshot(navStackRef.current[navStackRef.current.length - 1]);
        return;
      }

      const root: NavSnapshot = {
        podblock: true,
        stepId: 0,
        tab: "feed",
        searchActive: false,
        selectedPodcast: null,
        playerExpanded: false,
        detailEpisodeId: null,
      };
      navStackRef.current = [root];
      applyNavSnapshot(root);
    };

    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, [accessBlocked, applyNavSnapshot, authenticated, me]);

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
    setSearchActive(false);
    setSelectedSearchPodcast(null);
    setPlayerExpanded(false);
    setIsPlaying(false);
    historyInitializedRef.current = false;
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
        if (variant === prev.variant && seekToSeconds === undefined) {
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

  const handleSelectEpisode = useCallback(
    (item: FeedEpisodeItem) => {
      detailItemCacheRef.current.set(item.episode_id, item);
      const cur = currentNavSnapshot();
      if (cur.detailEpisodeId === item.episode_id) return;
      pushNav({
        tab: cur.tab,
        searchActive: cur.searchActive,
        selectedPodcast: cur.selectedPodcast,
        playerExpanded: cur.playerExpanded,
        detailEpisodeId: item.episode_id,
      });
    },
    [currentNavSnapshot, pushNav]
  );

  const handleCloseDetail = useCallback(() => {
    const cur = currentNavSnapshot();
    if (!cur.detailEpisodeId) {
      setDetailEpisodeId(null);
      setFallbackDetailItem(null);
      return;
    }
    popToNavMatch((snap) => snap.detailEpisodeId === null, {
      tab: cur.tab,
      searchActive: cur.searchActive,
      selectedPodcast: cur.selectedPodcast,
      playerExpanded: cur.playerExpanded,
      detailEpisodeId: null,
    });
  }, [currentNavSnapshot, popToNavMatch]);

  const handlePlayerExpandedChange = useCallback(
    (nextExpanded: boolean) => {
      const cur = currentNavSnapshot();
      if (nextExpanded) {
        if (cur.playerExpanded && !cur.detailEpisodeId) return;
        if (cur.playerExpanded && cur.detailEpisodeId) {
          popToNavMatch(
            (snap) => snap.playerExpanded && snap.detailEpisodeId === null,
            {
              tab: cur.tab,
              searchActive: cur.searchActive,
              selectedPodcast: cur.selectedPodcast,
              playerExpanded: true,
              detailEpisodeId: null,
            }
          );
          return;
        }
        pushNav({
          tab: cur.tab,
          searchActive: cur.searchActive,
          selectedPodcast: cur.selectedPodcast,
          playerExpanded: true,
          detailEpisodeId: null,
        });
        return;
      }
      if (!cur.playerExpanded) {
        setPlayerExpanded(false);
        return;
      }
      popToNavMatch((snap) => !snap.playerExpanded && snap.detailEpisodeId === null, {
        tab: cur.tab,
        searchActive: cur.searchActive,
        selectedPodcast: cur.selectedPodcast,
        playerExpanded: false,
        detailEpisodeId: null,
      });
    },
    [currentNavSnapshot, popToNavMatch, pushNav]
  );

  const handleSearchActiveChange = useCallback(
    (nextActive: boolean) => {
      const cur = currentNavSnapshot();
      if (nextActive) {
        if (cur.searchActive) return;
        pushNav({
          tab: cur.tab,
          searchActive: true,
          selectedPodcast: null,
          playerExpanded: false,
          detailEpisodeId: null,
        });
        return;
      }
      if (!cur.searchActive && !cur.selectedPodcast) {
        setSearchActive(false);
        setSelectedSearchPodcast(null);
        return;
      }
      popToNavMatch(
        (snap) => !snap.searchActive && snap.selectedPodcast === null,
        {
          tab: cur.tab,
          searchActive: false,
          selectedPodcast: null,
          playerExpanded: false,
          detailEpisodeId: null,
        }
      );
    },
    [currentNavSnapshot, popToNavMatch, pushNav]
  );

  const handleSelectSearchPodcast = useCallback(
    (podcast: UnifiedSearchPodcastTarget | null) => {
      const cur = currentNavSnapshot();
      if (podcast) {
        if (cur.selectedPodcast?.podcast_id === podcast.podcast_id) return;
        pushNav({
          tab: cur.tab,
          searchActive: true,
          selectedPodcast: podcast,
          playerExpanded: false,
          detailEpisodeId: null,
        });
        return;
      }
      if (!cur.selectedPodcast) {
        setSelectedSearchPodcast(null);
        return;
      }
      popToNavMatch((snap) => snap.selectedPodcast === null, {
        tab: cur.tab,
        searchActive: cur.searchActive,
        selectedPodcast: null,
        playerExpanded: false,
        detailEpisodeId: null,
      });
    },
    [currentNavSnapshot, popToNavMatch, pushNav]
  );

  const handleTabChange = useCallback(
    (nextTab: Tab) => {
      const cur = currentNavSnapshot();
      if (
        cur.tab === nextTab &&
        !cur.searchActive &&
        !cur.selectedPodcast &&
        !cur.playerExpanded &&
        !cur.detailEpisodeId
      ) {
        return;
      }
      if (nextTab === "feed") {
        popToNavMatch(
          (snap) =>
            snap.tab === "feed" &&
            !snap.searchActive &&
            snap.selectedPodcast === null &&
            !snap.playerExpanded &&
            snap.detailEpisodeId === null,
          {
            tab: "feed",
            searchActive: false,
            selectedPodcast: null,
            playerExpanded: false,
            detailEpisodeId: null,
          }
        );
        return;
      }
      if (
        cur.tab === "feed" &&
        !cur.searchActive &&
        !cur.selectedPodcast &&
        !cur.playerExpanded &&
        !cur.detailEpisodeId
      ) {
        pushNav({
          tab: nextTab,
          searchActive: false,
          selectedPodcast: null,
          playerExpanded: false,
          detailEpisodeId: null,
        });
      } else {
        replaceNav({
          tab: nextTab,
          searchActive: false,
          selectedPodcast: null,
          playerExpanded: false,
          detailEpisodeId: null,
        });
      }
    },
    [currentNavSnapshot, popToNavMatch, pushNav, replaceNav]
  );

  const handleOpenCurrentTrackDetails = useCallback(() => {
    if (!currentTrack) return;
    const found = feedItems.find(
      (entry) => entry.episode_id === currentTrack.episode_id
    );
    const targetItem: FeedEpisodeItem = found ?? {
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
    };
    handleSelectEpisode(targetItem);
  }, [currentTrack, feedItems, handleSelectEpisode]);

  const registerProcessFn = useCallback(
    (fn: (item: FeedEpisodeItem) => Promise<void>) => {
      processFnRef.current = fn;
    },
    []
  );

  const activeDetailItem = detailEpisodeId
    ? (feedItems.find((entry) => entry.episode_id === detailEpisodeId) ??
        detailItemCacheRef.current.get(detailEpisodeId) ??
        fallbackDetailItem)
    : null;

  useEffect(() => {
    if (!me?.user_id) return;
    if (restoredTrackForUserRef.current === me.user_id) return;
    restoredTrackForUserRef.current = me.user_id;
    setCurrentTrack((prev) => prev ?? getLastPlayedTrack(me.user_id));
    setSubscriptions((prev) =>
      prev.length > 0 ? prev : (getCachedSubscriptions(me.user_id) ?? [])
    );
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
          onClick={() => handleTabChange("feed")}
        >
          Feed
        </button>
        <button
          type="button"
          className={`tab ${tab === "subscriptions" ? "tab-active" : ""}`}
          onClick={() => handleTabChange("subscriptions")}
        >
          Subscriptions
        </button>
        {me.role === "admin" && (
          <button
            type="button"
            className={`tab ${tab === "admin" ? "tab-active" : ""}`}
            onClick={() => handleTabChange("admin")}
          >
            Admin
          </button>
        )}
      </nav>

      <main className="main-content">
        {tab !== "admin" && (
          <UnifiedSearch
            userId={me.user_id}
            active={searchActive}
            feedItems={feedItems}
            subscriptions={subscriptions}
            selectedPodcast={selectedSearchPodcast}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            actionBusyMap={actionBusyMap}
            onActiveChange={handleSearchActiveChange}
            onSelectPodcast={handleSelectSearchPodcast}
            onSubscriptionsUpdated={(nextSubs) => {
              setSubscriptions(nextSubs);
              setSubscriptionsVersion((v) => v + 1);
            }}
            onPlayTrack={handlePlayTrack}
            onSelectEpisode={handleSelectEpisode}
            onProcess={(item) => {
              void processFnRef.current?.(item);
            }}
          />
        )}

        <div className={tab === "feed" && !searchActive ? "" : "tab-panel-hidden"}>
          <EpisodeFeed
            userId={me.user_id}
            subscriptionsVersion={subscriptionsVersion}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onPlayTrack={handlePlayTrack}
            onSelectEpisode={handleSelectEpisode}
            onItemsSync={setFeedItems}
            onSubscriptionsSync={setSubscriptions}
            onProcessRef={registerProcessFn}
            onActionBusyChange={setActionBusyMap}
            onGoToSubscriptions={() => handleTabChange("subscriptions")}
          />
        </div>
        <div
          className={
            tab === "subscriptions" && !searchActive ? "" : "tab-panel-hidden"
          }
        >
          <SubscriptionsView
            userId={me.user_id}
            subscriptionsVersion={subscriptionsVersion}
            onSubscriptionsSync={setSubscriptions}
            onSubscriptionsChanged={(nextSubs) => {
              if (nextSubs) {
                setSubscriptions(nextSubs);
              }
              setSubscriptionsVersion((v) => v + 1);
            }}
            onOpenPodcast={(podcast) => handleSelectSearchPodcast(podcast)}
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
        onClose={handleCloseDetail}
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
        expanded={playerExpanded && !activeDetailItem}
        onExpandedChange={handlePlayerExpandedChange}
        onPlayingChange={setIsPlaying}
        onSwitchVariant={(variant) => handleSwitchVariant(variant)}
        onOpenDetails={handleOpenCurrentTrackDetails}
      />
    </div>
  );
}

export default App;
