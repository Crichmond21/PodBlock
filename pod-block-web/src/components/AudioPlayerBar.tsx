import { TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import { getEpisodeAudio, getEpisodeDetail } from "../api/client";
import { AudioVariant, PlayerTrack } from "../types";
import { formatDuration } from "../utils/format";
import {
  getSavedPlaybackPosition,
  getStoredPlaybackSpeed,
  savePlaybackPosition,
  setStoredPlaybackSpeed,
} from "../utils/storage";
import {
  EpisodeTimeline,
  hasTimelineData,
  mapPlaybackPosition,
} from "../utils/timeline";

interface AudioPlayerBarProps {
  track: PlayerTrack | null;
  playSignal: number;
  seekRequest: { seq: number; seconds: number } | null;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onPlayingChange: (playing: boolean) => void;
  onSwitchVariant: (variant: AudioVariant) => void;
  onOpenDetails: () => void;
}

interface CachedAudioUrl {
  cacheKey: string;
  url: string;
  fetchedAt: number;
  expiresInMs: number;
  durationSeconds: number | null;
}

interface PendingSeek {
  seconds: number;
  isExactSeek: boolean;
}

interface VariantSwitchOrigin {
  episode_id: string;
  variant: AudioVariant;
  seconds: number;
}

interface LoadAudioOptions {
  forceRefresh?: boolean;
  resumeAt?: number;
  isExactSeek?: boolean;
  autoPlay?: boolean;
  mapFrom?: { variant: AudioVariant; seconds: number };
}

const SPEEDS = [1, 1.25, 1.5, 1.75, 2] as const;
const MAX_URL_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

function trackCacheKey(track: Pick<PlayerTrack, "episode_id" | "variant">): string {
  return `${track.episode_id}:${track.variant}`;
}

function getInitialSpeedIndex(): number {
  const saved = getStoredPlaybackSpeed();
  const idx = SPEEDS.findIndex((s) => Math.abs(s - saved) < 0.01);
  return idx >= 0 ? idx : 0;
}

function PlayIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8 5.14v14l11-7-11-7z" />
    </svg>
  );
}

function PauseIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z" />
    </svg>
  );
}

function ChevronDownIcon({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function AudioPlayerBar({
  track,
  playSignal,
  seekRequest,
  expanded,
  onExpandedChange,
  onPlayingChange,
  onSwitchVariant,
  onOpenDetails,
}: AudioPlayerBarProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const urlCacheRef = useRef<Map<string, CachedAudioUrl>>(new Map());
  const timelineCacheRef = useRef<Map<string, EpisodeTimeline>>(new Map());
  const pendingResumeTimeRef = useRef<PendingSeek | null>(null);
  const pendingSwitchOriginRef = useRef<VariantSwitchOrigin | null>(null);
  const lastSavedSecRef = useRef<number>(-1);
  const errorRetriedKeyRef = useRef<string | null>(null);
  const loadedTrackRef = useRef<{
    episode_id: string;
    variant: AudioVariant;
  } | null>(null);
  const activeAudioKeyRef = useRef<string | null>(null);
  const loadGenRef = useRef<number>(0);
  const lastHandledSeekSeqRef = useRef<number>(0);
  const lastMediaPosSecRef = useRef<number>(-1);
  const currentTimeRef = useRef<number>(0);
  const wantPlayRef = useRef(false);
  const dragStartRef = useRef<{ y: number; time: number } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speedIndex, setSpeedIndex] = useState<number>(() => getInitialSpeedIndex());
  const [error, setError] = useState<string | null>(null);
  const [dragY, setDragY] = useState(0);

  const speed = SPEEDS[speedIndex];

  const getEffectiveTime = useCallback((key: string): number => {
    if (pendingResumeTimeRef.current !== null) {
      return pendingResumeTimeRef.current.seconds;
    }
    const audio = audioRef.current;
    if (audio && activeAudioKeyRef.current === key && audio.readyState >= 1) {
      return audio.currentTime;
    }
    return currentTimeRef.current;
  }, []);

  const cacheEpisodeTimeline = useCallback(
    (episodeId: string, incoming: EpisodeTimeline) => {
      const existing = timelineCacheRef.current.get(episodeId);
      const next: EpisodeTimeline = {
        keptSegments:
          incoming.keptSegments && incoming.keptSegments.length > 0
            ? incoming.keptSegments
            : (existing?.keptSegments ?? incoming.keptSegments ?? null),
        adIntervals: Array.isArray(incoming.adIntervals)
          ? incoming.adIntervals
          : (existing?.adIntervals ?? null),
      };
      if (hasTimelineData(next)) {
        timelineCacheRef.current.set(episodeId, next);
      }
    },
    []
  );

  const resolveEpisodeTimeline = useCallback(
    async (episodeId: string): Promise<EpisodeTimeline | null> => {
      const cached = timelineCacheRef.current.get(episodeId);
      if (cached) {
        return cached;
      }
      try {
        const detail = await getEpisodeDetail(episodeId);
        cacheEpisodeTimeline(episodeId, {
          keptSegments: detail.kept_audio_segments ?? null,
          adIntervals: detail.ad_intervals ?? null,
        });
        return timelineCacheRef.current.get(episodeId) ?? null;
      } catch {
        return null;
      }
    },
    [cacheEpisodeTimeline]
  );

  const applyPendingSeek = useCallback(
    (audio: HTMLAudioElement, target: PlayerTrack): boolean => {
      if (pendingResumeTimeRef.current === null || audio.readyState < 1) {
        return false;
      }
      const { seconds: targetTime, isExactSeek } = pendingResumeTimeRef.current;
      pendingResumeTimeRef.current = null;
      pendingSwitchOriginRef.current = null;

      if (isExactSeek) {
        const maxSeek =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? Math.max(0, audio.duration - 0.1)
            : targetTime;
        const clamped = Math.max(0, Math.min(targetTime, maxSeek));
        audio.currentTime = clamped;
        currentTimeRef.current = clamped;
        setCurrentTime(clamped);
        savePlaybackPosition(target.episode_id, clamped, target.variant);
        return true;
      }

      if (
        !Number.isFinite(audio.duration) ||
        targetTime < audio.duration - 2
      ) {
        audio.currentTime = targetTime;
        currentTimeRef.current = targetTime;
        setCurrentTime(targetTime);
        return true;
      }

      return false;
    },
    []
  );

  const fetchFreshAudioUrl = useCallback(
    async (target: PlayerTrack) => {
      const key = trackCacheKey(target);
      try {
        const res = await getEpisodeAudio(target.episode_id, target.variant);
        cacheEpisodeTimeline(target.episode_id, {
          keptSegments: res.kept_audio_segments ?? null,
          adIntervals: res.ad_intervals ?? null,
        });
        const entry: CachedAudioUrl = {
          cacheKey: key,
          url: res.url,
          fetchedAt: Date.now(),
          expiresInMs:
            res.expires_in > 0
              ? Math.max(res.expires_in * 1000, 60_000)
              : MAX_URL_AGE_MS,
          durationSeconds:
            typeof res.duration_seconds === "number" && res.duration_seconds > 0
              ? res.duration_seconds
              : null,
        };
        urlCacheRef.current.set(key, entry);
        return entry;
      } catch (err) {
        if (target.variant === "original" && target.mp3_rss_link) {
          const fallbackEntry: CachedAudioUrl = {
            cacheKey: key,
            url: target.mp3_rss_link,
            fetchedAt: Date.now(),
            expiresInMs: MAX_URL_AGE_MS,
            durationSeconds: null,
          };
          urlCacheRef.current.set(key, fallbackEntry);
          return fallbackEntry;
        }
        throw err;
      }
    },
    [cacheEpisodeTimeline]
  );

  const isCachedUrlStale = useCallback((cached: CachedAudioUrl | undefined) => {
    if (!cached) return true;
    const age = Date.now() - cached.fetchedAt;
    if (age > MAX_URL_AGE_MS) return true;
    if (age > Math.max(cached.expiresInMs - 30_000, 30_000)) return true;
    return false;
  }, []);

  const loadAndPlayEpisode = useCallback(
    async (target: PlayerTrack, options: LoadAudioOptions = {}) => {
      const audio = audioRef.current;
      if (!audio) return;

      const {
        forceRefresh = false,
        resumeAt,
        isExactSeek: requestedExactSeek,
        autoPlay = true,
        mapFrom,
      } = options;

      const gen = ++loadGenRef.current;
      const key = trackCacheKey(target);
      wantPlayRef.current = autoPlay;
      setLoadingAudio(autoPlay);
      setError(null);

      // Update displayed time immediately if timeline is already cached
      if (mapFrom) {
        const cachedTimeline = timelineCacheRef.current.get(target.episode_id);
        if (cachedTimeline) {
          const optimisticSec = mapPlaybackPosition(
            mapFrom.seconds,
            mapFrom.variant,
            target.variant,
            cachedTimeline
          );
          currentTimeRef.current = optimisticSec;
          setCurrentTime(optimisticSec);
        }
      }

      try {
        let cached = urlCacheRef.current.get(key);
        if (forceRefresh || isCachedUrlStale(cached)) {
          cached = await fetchFreshAudioUrl(target);
          if (loadGenRef.current !== gen) return;
        }

        if (cached!.durationSeconds && target.duration_seconds == null) {
          setDuration(cached!.durationSeconds);
        }

        let startSec: number;
        let isExactSeek: boolean;
        if (mapFrom) {
          const timeline =
            timelineCacheRef.current.get(target.episode_id) ??
            (await resolveEpisodeTimeline(target.episode_id));
          if (loadGenRef.current !== gen) return;
          startSec = mapPlaybackPosition(
            mapFrom.seconds,
            mapFrom.variant,
            target.variant,
            timeline
          );
          isExactSeek = true;
          currentTimeRef.current = startSec;
          setCurrentTime(startSec);
          savePlaybackPosition(target.episode_id, startSec, target.variant);
        } else if (resumeAt !== undefined) {
          startSec = Math.max(0, resumeAt);
          isExactSeek = requestedExactSeek ?? true;
        } else {
          startSec = getSavedPlaybackPosition(target.episode_id, target.variant);
          isExactSeek = false;
        }

        pendingResumeTimeRef.current =
          isExactSeek || startSec > 0
            ? { seconds: startSec, isExactSeek }
            : null;
        activeAudioKeyRef.current = key;

        if (audio.src !== cached!.url) {
          audio.src = cached!.url;
          audio.load();
        } else if (audio.readyState >= 1) {
          applyPendingSeek(audio, target);
        }

        audio.playbackRate = speed;
        if (autoPlay) {
          await audio.play();
          if (loadGenRef.current !== gen) return;
          if (pendingResumeTimeRef.current !== null && audio.readyState >= 1) {
            applyPendingSeek(audio, target);
          }
        }
      } catch (err) {
        if (loadGenRef.current !== gen) return;
        if (autoPlay) {
          setError(
            err instanceof Error ? err.message : "Could not load episode audio."
          );
          wantPlayRef.current = false;
          setIsPlaying(false);
          onPlayingChange(false);
        }
      } finally {
        if (loadGenRef.current === gen) {
          setLoadingAudio(false);
        }
      }
    },
    [
      applyPendingSeek,
      fetchFreshAudioUrl,
      isCachedUrlStale,
      onPlayingChange,
      resolveEpisodeTimeline,
      speed,
    ]
  );

  const togglePlayPause = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !track) return;

    if (!audio.paused) {
      wantPlayRef.current = false;
      audio.pause();
      return;
    }

    const key = trackCacheKey(track);
    const cached = urlCacheRef.current.get(key);
    const pendingOrigin =
      pendingSwitchOriginRef.current?.episode_id === track.episode_id &&
      pendingResumeTimeRef.current === null
        ? pendingSwitchOriginRef.current
        : null;
    const resumeAt = getEffectiveTime(key);
    const isExactSeek = pendingResumeTimeRef.current?.isExactSeek ?? false;

    if (pendingOrigin) {
      await loadAndPlayEpisode(track, {
        forceRefresh: isCachedUrlStale(cached),
        mapFrom: {
          variant: pendingOrigin.variant,
          seconds: pendingOrigin.seconds,
        },
        autoPlay: true,
      });
      return;
    }

    if (!audio.src || activeAudioKeyRef.current !== key || isCachedUrlStale(cached)) {
      await loadAndPlayEpisode(track, {
        forceRefresh: true,
        resumeAt,
        isExactSeek,
        autoPlay: true,
      });
      return;
    }

    try {
      wantPlayRef.current = true;
      audio.playbackRate = speed;
      if (pendingResumeTimeRef.current !== null && audio.readyState >= 1) {
        applyPendingSeek(audio, track);
      }
      await audio.play();
    } catch {
      await loadAndPlayEpisode(track, {
        forceRefresh: true,
        resumeAt,
        isExactSeek,
        autoPlay: true,
      });
    }
  }, [
    applyPendingSeek,
    getEffectiveTime,
    isCachedUrlStale,
    loadAndPlayEpisode,
    speed,
    track,
  ]);

  useEffect(() => {
    if (!track) {
      loadGenRef.current += 1;
      loadedTrackRef.current = null;
      activeAudioKeyRef.current = null;
      pendingResumeTimeRef.current = null;
      pendingSwitchOriginRef.current = null;
      wantPlayRef.current = false;
      onExpandedChange(false);
      return;
    }

    const key = trackCacheKey(track);
    const hasPendingSeek =
      seekRequest !== null && seekRequest.seq !== lastHandledSeekSeqRef.current;
    const requestedSeekSec = hasPendingSeek ? seekRequest.seconds : undefined;
    if (hasPendingSeek) {
      lastHandledSeekSeqRef.current = seekRequest.seq;
    }

    const prevLoaded = loadedTrackRef.current;
    if (
      prevLoaded &&
      prevLoaded.episode_id === track.episode_id &&
      prevLoaded.variant === track.variant
    ) {
      if (requestedSeekSec !== undefined) {
        pendingSwitchOriginRef.current = null;
        const audio = audioRef.current;
        if (audio) {
          if (activeAudioKeyRef.current === key && audio.readyState >= 1) {
            audio.currentTime = requestedSeekSec;
            currentTimeRef.current = requestedSeekSec;
            setCurrentTime(requestedSeekSec);
            savePlaybackPosition(track.episode_id, requestedSeekSec, track.variant);
          } else {
            pendingResumeTimeRef.current = {
              seconds: requestedSeekSec,
              isExactSeek: true,
            };
            currentTimeRef.current = requestedSeekSec;
            setCurrentTime(requestedSeekSec);
          }
          if (audio.paused) {
            wantPlayRef.current = true;
            void audio.play().catch(() => {});
          }
        }
        return;
      }
      if (playSignal > 0) {
        void togglePlayPause();
      }
      return;
    }

    const isVariantSwitch =
      prevLoaded !== null &&
      prevLoaded.episode_id === track.episode_id &&
      prevLoaded.variant !== track.variant;

    loadedTrackRef.current = {
      episode_id: track.episode_id,
      variant: track.variant,
    };
    errorRetriedKeyRef.current = null;
    lastSavedSecRef.current = -1;

    if (isVariantSwitch && requestedSeekSec === undefined) {
      const prevKey = trackCacheKey(prevLoaded);
      const origin: VariantSwitchOrigin =
        pendingSwitchOriginRef.current?.episode_id === track.episode_id
          ? pendingSwitchOriginRef.current
          : {
              episode_id: prevLoaded.episode_id,
              variant: prevLoaded.variant,
              seconds: getEffectiveTime(prevKey),
            };
      pendingSwitchOriginRef.current = origin;
      savePlaybackPosition(origin.episode_id, origin.seconds, origin.variant);

      const shouldAutoPlay = wantPlayRef.current;
      activeAudioKeyRef.current = null;
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause();
      }

      setDuration(track.duration_seconds ?? 0);
      void loadAndPlayEpisode(track, {
        mapFrom: { variant: origin.variant, seconds: origin.seconds },
        autoPlay: shouldAutoPlay,
      });
      return;
    }

    pendingSwitchOriginRef.current = null;
    activeAudioKeyRef.current = null;
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }

    const initialPos =
      requestedSeekSec !== undefined
        ? requestedSeekSec
        : getSavedPlaybackPosition(track.episode_id, track.variant);
    currentTimeRef.current = initialPos;
    setCurrentTime(initialPos);
    setDuration(track.duration_seconds ?? 0);
    const shouldAutoPlay = playSignal > 0 || requestedSeekSec !== undefined;
    void loadAndPlayEpisode(track, {
      resumeAt: requestedSeekSec,
      isExactSeek: requestedSeekSec !== undefined,
      autoPlay: shouldAutoPlay,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.episode_id, track?.variant, playSignal, seekRequest?.seq]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  }, [speed]);

  useEffect(() => {
    if (!expanded) {
      setDragY(0);
      dragStartRef.current = null;
    }
  }, [expanded]);

  const seekTo = useCallback(
    (seconds: number) => {
      const audio = audioRef.current;
      if (!audio || !track) return;
      const key = trackCacheKey(track);
      const isActiveReady =
        activeAudioKeyRef.current === key && audio.readyState >= 1;
      const maxDur = Number.isFinite(audio.duration)
        ? audio.duration
        : duration;
      const clamped =
        maxDur > 0
          ? Math.max(0, Math.min(maxDur, seconds))
          : Math.max(0, seconds);
      pendingSwitchOriginRef.current = null;
      if (isActiveReady) {
        pendingResumeTimeRef.current = null;
        audio.currentTime = clamped;
      } else {
        pendingResumeTimeRef.current = { seconds: clamped, isExactSeek: true };
      }
      currentTimeRef.current = clamped;
      setCurrentTime(clamped);
      savePlaybackPosition(track.episode_id, clamped, track.variant);
    },
    [duration, track]
  );

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      if (!track) return;
      seekTo(getEffectiveTime(trackCacheKey(track)) + deltaSeconds);
    },
    [getEffectiveTime, seekTo, track]
  );

  const togglePlayPauseRef = useRef(togglePlayPause);
  togglePlayPauseRef.current = togglePlayPause;
  const seekByRef = useRef(seekBy);
  seekByRef.current = seekBy;
  const seekToRef = useRef(seekTo);
  seekToRef.current = seekTo;

  const trackEpisodeId = track?.episode_id ?? null;
  const trackTitle = track?.title ?? "";
  const trackShow = track?.podcast_title ?? "";
  const trackArtwork = track?.podcast_image_url ?? "";

  useEffect(() => {
    if (!("mediaSession" in navigator) || !trackEpisodeId) return;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: trackTitle,
      artist: trackShow,
      album: "PodBlock",
      artwork: trackArtwork ? [{ src: trackArtwork }] : [],
    });

    const actions: Array<
      [MediaSessionAction, MediaSessionActionHandler | null]
    > = [
      ["play", () => void togglePlayPauseRef.current()],
      ["pause", () => audioRef.current?.pause()],
      ["stop", () => audioRef.current?.pause()],
      ["seekbackward", () => seekByRef.current(-10)],
      ["seekforward", () => seekByRef.current(10)],
      ["previoustrack", () => seekByRef.current(-10)],
      ["nexttrack", () => seekByRef.current(10)],
      [
        "seekto",
        (details) => {
          if (typeof details.seekTime === "number") {
            seekToRef.current(details.seekTime);
          }
        },
      ],
    ];

    for (const [action, handler] of actions) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // ignore unsupported media session actions
      }
    }

    return () => {
      for (const [action] of actions) {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch {
          // ignore unsupported media session actions
        }
      }
    };
  }, [trackArtwork, trackEpisodeId, trackShow, trackTitle]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = !track
      ? "none"
      : isPlaying
        ? "playing"
        : "paused";
  }, [isPlaying, track]);

  useEffect(() => {
    if (!("mediaSession" in navigator) || !track) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const wholeSec = Math.floor(currentTime);
    if (wholeSec === lastMediaPosSecRef.current) return;
    lastMediaPosSecRef.current = wholeSec;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: speed,
        position: Math.min(currentTime, duration),
      });
    } catch {
      // ignore unsupported browsers
    }
  }, [currentTime, duration, speed, track]);

  useEffect(() => {
    if (!track) return;
    const key = trackCacheKey(track);

    const persistNow = () => {
      savePlaybackPosition(track.episode_id, getEffectiveTime(key), track.variant);
    };

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        persistNow();
        return;
      }
      if (document.visibilityState === "visible") {
        const audio = audioRef.current;
        const cached = urlCacheRef.current.get(key);
        if (audio && audio.paused && isCachedUrlStale(cached)) {
          void loadAndPlayEpisode(track, {
            forceRefresh: true,
            resumeAt: getEffectiveTime(key),
            isExactSeek: pendingResumeTimeRef.current?.isExactSeek ?? false,
            autoPlay: false,
          });
        }
      }
    };

    window.addEventListener("pagehide", persistNow);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("pagehide", persistNow);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [getEffectiveTime, isCachedUrlStale, loadAndPlayEpisode, track]);

  function handleSelectSpeed(idx: number) {
    setSpeedIndex(idx);
    setStoredPlaybackSpeed(SPEEDS[idx]);
  }

  function handleSheetTouchStart(e: TouchEvent<HTMLDivElement>) {
    if (e.touches.length !== 1) return;
    dragStartRef.current = {
      y: e.touches[0].clientY,
      time: Date.now(),
    };
  }

  function handleSheetTouchMove(e: TouchEvent<HTMLDivElement>) {
    if (!dragStartRef.current || e.touches.length !== 1) return;
    const delta = e.touches[0].clientY - dragStartRef.current.y;
    if (delta > 0) {
      setDragY(delta);
    } else {
      setDragY(0);
    }
  }

  function handleSheetTouchEnd() {
    if (!dragStartRef.current) return;
    const elapsed = Date.now() - dragStartRef.current.time;
    const shouldDismiss = dragY > 85 || (dragY > 36 && elapsed < 220);
    dragStartRef.current = null;
    setDragY(0);
    if (shouldDismiss) {
      onExpandedChange(false);
    }
  }

  useEffect(() => {
    const el = dockRef.current;
    if (!track || expanded || !el) {
      document.documentElement.style.removeProperty("--player-dock-height");
      return;
    }

    const updateHeight = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) {
        document.documentElement.style.setProperty("--player-dock-height", `${h}px`);
      }
    };

    updateHeight();

    if (typeof ResizeObserver === "undefined") {
      return () => {
        document.documentElement.style.removeProperty("--player-dock-height");
      };
    }

    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--player-dock-height");
    };
  }, [track, expanded, error]);

  if (!track) return null;

  const effectiveDuration =
    duration > 0 ? duration : track.duration_seconds ?? 0;
  const remaining = Math.max(0, effectiveDuration - currentTime);
  const progressPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (currentTime / effectiveDuration) * 100))
      : 0;
  const trackKey = trackCacheKey(track);

  return (
    <>
      <audio
        ref={audioRef}
        preload="auto"
        playsInline
        onLoadedMetadata={() => {
          const audio = audioRef.current;
          if (!audio || activeAudioKeyRef.current !== trackKey) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
          applyPendingSeek(audio, track);
        }}
        onPlay={() => {
          if (activeAudioKeyRef.current !== trackKey) return;
          wantPlayRef.current = true;
          setIsPlaying(true);
          onPlayingChange(true);
        }}
        onPause={() => {
          if (activeAudioKeyRef.current !== trackKey) return;
          wantPlayRef.current = false;
          setIsPlaying(false);
          onPlayingChange(false);
          if (audioRef.current && pendingResumeTimeRef.current === null) {
            savePlaybackPosition(
              track.episode_id,
              audioRef.current.currentTime,
              track.variant
            );
          }
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (!audio || activeAudioKeyRef.current !== trackKey) return;
          if (pendingResumeTimeRef.current !== null) return;
          const nowSec = audio.currentTime;
          currentTimeRef.current = nowSec;
          setCurrentTime(nowSec);
          const wholeSec = Math.floor(nowSec);
          if (wholeSec !== lastSavedSecRef.current) {
            lastSavedSecRef.current = wholeSec;
            savePlaybackPosition(track.episode_id, wholeSec, track.variant);
          }
        }}
        onEnded={() => {
          if (activeAudioKeyRef.current !== trackKey) return;
          wantPlayRef.current = false;
          setIsPlaying(false);
          onPlayingChange(false);
          savePlaybackPosition(track.episode_id, 0, track.variant);
        }}
        onError={() => {
          if (activeAudioKeyRef.current !== trackKey) return;
          if (errorRetriedKeyRef.current === trackKey) {
            setError("Audio playback failed. Tap Play to retry.");
            wantPlayRef.current = false;
            setIsPlaying(false);
            onPlayingChange(false);
            return;
          }
          errorRetriedKeyRef.current = trackKey;
          void loadAndPlayEpisode(track, {
            forceRefresh: true,
            resumeAt: getEffectiveTime(trackKey),
            isExactSeek: pendingResumeTimeRef.current?.isExactSeek ?? false,
            autoPlay: wantPlayRef.current,
          });
        }}
      />

      {expanded ? (
        <div
          className="player-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Now playing"
          style={
            dragY > 0
              ? { transform: `translateY(${dragY}px)`, transition: "none" }
              : undefined
          }
        >
          <div className="player-sheet-inner">
            <div
              className="player-sheet-drag-zone"
              onTouchStart={handleSheetTouchStart}
              onTouchMove={handleSheetTouchMove}
              onTouchEnd={handleSheetTouchEnd}
              onTouchCancel={handleSheetTouchEnd}
            >
              <div
                className="player-sheet-grabber-wrap"
                onClick={() => onExpandedChange(false)}
              >
                <div className="player-sheet-grabber" />
              </div>

              <div className="player-sheet-topbar">
                <button
                  type="button"
                  className="player-sheet-chevron-btn"
                  onClick={() => onExpandedChange(false)}
                  aria-label="Collapse now playing"
                >
                  <ChevronDownIcon size={26} />
                </button>
                <span className="player-sheet-context muted">
                  {track.podcast_title}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onOpenDetails}
                >
                  Details
                </button>
              </div>

              <div className="player-sheet-hero">
                <div className="artwork-box artwork-xl-box">
                  <img
                    src={track.podcast_image_url}
                    alt=""
                    className="artwork-lg"
                    onError={(e) => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="player-sheet-meta">
              <div className="player-sheet-title-row">
                <h2 className="player-sheet-title">{track.title}</h2>
                <div className="segmented" role="group" aria-label="Audio version">
                  <button
                    type="button"
                    className={`seg-btn ${
                      track.variant === "clean" ? "seg-btn-active" : ""
                    }`}
                    disabled={!track.has_clean_audio}
                    onClick={() => onSwitchVariant("clean")}
                  >
                    Ad-Free
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${
                      track.variant === "original" ? "seg-btn-active" : ""
                    }`}
                    onClick={() => onSwitchVariant("original")}
                  >
                    Unedited
                  </button>
                </div>
              </div>
              <p className="player-sheet-show muted">
                {track.podcast_title}
                {track.variant === "original" ? " · Unedited Audio" : " · Ad-Free"}
              </p>
            </div>

            {error && <div className="banner banner-error">{error}</div>}

            <div className="player-sheet-seek">
              <input
                type="range"
                className="seek-bar seek-bar-lg"
                min={0}
                max={effectiveDuration > 0 ? effectiveDuration : 100}
                step={1}
                value={Math.min(
                  currentTime,
                  effectiveDuration > 0 ? effectiveDuration : 100
                )}
                onChange={(e) => seekTo(Number(e.target.value))}
                disabled={effectiveDuration <= 0}
                aria-label="Seek position"
              />
              <div className="player-sheet-times">
                <span>{formatDuration(currentTime)}</span>
                <span>
                  {effectiveDuration > 0
                    ? `-${formatDuration(remaining)}`
                    : "--:--"}
                </span>
              </div>
            </div>

            <div className="player-sheet-controls">
              <button
                type="button"
                className="btn btn-ghost player-skip-btn"
                onClick={() => seekBy(-60)}
              >
                -60s
              </button>
              <button
                type="button"
                className="btn btn-secondary player-skip-btn"
                onClick={() => seekBy(-15)}
              >
                -15s
              </button>
              <button
                type="button"
                className="btn btn-primary player-sheet-circle-play"
                onClick={() => void togglePlayPause()}
                disabled={loadingAudio}
                aria-label={isPlaying ? "Pause" : "Play"}
              >
                {loadingAudio ? "…" : isPlaying ? <PauseIcon size={28} /> : <PlayIcon size={28} />}
              </button>
              <button
                type="button"
                className="btn btn-secondary player-skip-btn"
                onClick={() => seekBy(30)}
              >
                +30s
              </button>
              <button
                type="button"
                className="btn btn-ghost player-skip-btn"
                onClick={() => seekBy(60)}
              >
                +60s
              </button>
            </div>

            <div className="player-sheet-speed-row">
              {SPEEDS.map((val, idx) => (
                <button
                  key={val}
                  type="button"
                  className={`btn btn-sm ${
                    speedIndex === idx ? "btn-primary" : "btn-secondary"
                  }`}
                  onClick={() => handleSelectSpeed(idx)}
                >
                  {val}x
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={dockRef}
          className="player-dock player-dock-tappable"
          role="region"
          aria-label="Audio player"
          onClick={() => onExpandedChange(true)}
        >
          <div className="player-dock-progress" aria-hidden="true">
            <div
              className="player-dock-progress-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="player-inner">
            <div className="player-dock-row">
              <div className="artwork-box player-dock-art">
                <img
                  src={track.podcast_image_url}
                  alt=""
                  className="artwork-sm"
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              </div>
              <div className="player-track">
                <div className="player-title">
                  {track.title}
                  {track.variant === "original" && (
                    <span className="player-variant-tag"> · Unedited</span>
                  )}
                </div>
                <div className="player-show muted">
                  {track.podcast_title}
                  {effectiveDuration > 0
                    ? ` · ${formatDuration(currentTime)} / ${formatDuration(effectiveDuration)}`
                    : ""}
                </div>
              </div>
              <div
                className="player-dock-actions"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => seekBy(-15)}
                  aria-label="Back 15 seconds"
                >
                  -15s
                </button>
                <button
                  type="button"
                  className="btn btn-primary player-dock-play"
                  onClick={() => void togglePlayPause()}
                  disabled={loadingAudio}
                  aria-label={isPlaying ? "Pause" : "Play"}
                >
                  {loadingAudio ? "…" : isPlaying ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
                </button>
              </div>
            </div>
            {error && <div className="player-error">{error}</div>}
          </div>
        </div>
      )}
    </>
  );
}
