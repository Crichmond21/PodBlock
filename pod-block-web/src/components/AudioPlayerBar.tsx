import { TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import { getEpisodeAudio } from "../api/client";
import { AudioVariant, PlayerTrack } from "../types";
import { formatDuration } from "../utils/format";
import {
  getSavedPlaybackPosition,
  getStoredPlaybackSpeed,
  savePlaybackPosition,
  setStoredPlaybackSpeed,
} from "../utils/storage";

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
  const urlCacheRef = useRef<Map<string, CachedAudioUrl>>(new Map());
  const pendingResumeTimeRef = useRef<number | null>(null);
  const lastSavedSecRef = useRef<number>(-1);
  const errorRetriedKeyRef = useRef<string | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const lastHandledSeekSeqRef = useRef<number>(0);
  const lastMediaPosSecRef = useRef<number>(-1);
  const isPlayingRef = useRef(false);
  const dragStartRef = useRef<{ y: number; time: number } | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speedIndex, setSpeedIndex] = useState<number>(() => getInitialSpeedIndex());
  const [error, setError] = useState<string | null>(null);
  const [dragY, setDragY] = useState(0);

  const speed = SPEEDS[speedIndex];

  const fetchFreshAudioUrl = useCallback(async (target: PlayerTrack) => {
    const key = trackCacheKey(target);
    try {
      const res = await getEpisodeAudio(target.episode_id, target.variant);
      const entry: CachedAudioUrl = {
        cacheKey: key,
        url: res.url,
        fetchedAt: Date.now(),
        expiresInMs:
          res.expires_in > 0
            ? Math.max(res.expires_in * 1000, 60_000)
            : MAX_URL_AGE_MS,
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
        };
        urlCacheRef.current.set(key, fallbackEntry);
        return fallbackEntry;
      }
      throw err;
    }
  }, []);

  const isCachedUrlStale = useCallback((cached: CachedAudioUrl | undefined) => {
    if (!cached) return true;
    const age = Date.now() - cached.fetchedAt;
    if (age > MAX_URL_AGE_MS) return true;
    if (age > Math.max(cached.expiresInMs - 30_000, 30_000)) return true;
    return false;
  }, []);

  const loadAndPlayEpisode = useCallback(
    async (
      target: PlayerTrack,
      forceRefresh = false,
      resumeAt?: number,
      autoPlay = true
    ) => {
      const audio = audioRef.current;
      if (!audio) return;

      const key = trackCacheKey(target);
      setLoadingAudio(autoPlay);
      setError(null);

      try {
        let cached = urlCacheRef.current.get(key);
        if (forceRefresh || isCachedUrlStale(cached)) {
          cached = await fetchFreshAudioUrl(target);
        }

        const startSec =
          resumeAt !== undefined
            ? resumeAt
            : getSavedPlaybackPosition(target.episode_id, target.variant);

        pendingResumeTimeRef.current = startSec > 0 ? startSec : null;
        if (audio.src !== cached!.url) {
          audio.src = cached!.url;
          audio.load();
        } else if (pendingResumeTimeRef.current !== null) {
          audio.currentTime = pendingResumeTimeRef.current;
          setCurrentTime(pendingResumeTimeRef.current);
          pendingResumeTimeRef.current = null;
        }

        audio.playbackRate = speed;
        if (autoPlay) {
          await audio.play();
        }
      } catch (err) {
        if (autoPlay) {
          setError(
            err instanceof Error ? err.message : "Could not load episode audio."
          );
          setIsPlaying(false);
          onPlayingChange(false);
        }
      } finally {
        setLoadingAudio(false);
      }
    },
    [fetchFreshAudioUrl, isCachedUrlStale, onPlayingChange, speed]
  );

  const togglePlayPause = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio || !track) return;

    if (!audio.paused) {
      audio.pause();
      return;
    }

    const cached = urlCacheRef.current.get(trackCacheKey(track));
    if (!audio.src || isCachedUrlStale(cached)) {
      await loadAndPlayEpisode(
        track,
        true,
        audio.currentTime || currentTime,
        true
      );
      return;
    }

    try {
      audio.playbackRate = speed;
      await audio.play();
    } catch {
      await loadAndPlayEpisode(
        track,
        true,
        audio.currentTime || currentTime,
        true
      );
    }
  }, [currentTime, isCachedUrlStale, loadAndPlayEpisode, speed, track]);

  useEffect(() => {
    if (!track) {
      loadedKeyRef.current = null;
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

    if (loadedKeyRef.current === key) {
      if (requestedSeekSec !== undefined) {
        const audio = audioRef.current;
        if (audio) {
          if (audio.readyState >= 1) {
            audio.currentTime = requestedSeekSec;
            setCurrentTime(requestedSeekSec);
            savePlaybackPosition(track.episode_id, requestedSeekSec, track.variant);
          } else {
            pendingResumeTimeRef.current = requestedSeekSec;
          }
          if (audio.paused) {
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

    loadedKeyRef.current = key;
    errorRetriedKeyRef.current = null;
    lastSavedSecRef.current = -1;
    const initialPos =
      requestedSeekSec !== undefined
        ? requestedSeekSec
        : getSavedPlaybackPosition(track.episode_id, track.variant);
    setCurrentTime(initialPos);
    setDuration(track.duration_seconds ?? 0);
    const shouldAutoPlay = playSignal > 0 || requestedSeekSec !== undefined;
    void loadAndPlayEpisode(track, false, requestedSeekSec, shouldAutoPlay);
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

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      const audio = audioRef.current;
      if (!audio || !track) return;
      const maxDur = Number.isFinite(audio.duration)
        ? audio.duration
        : duration;
      const next = Math.max(
        0,
        Math.min(maxDur || Number.MAX_SAFE_INTEGER, audio.currentTime + deltaSeconds)
      );
      audio.currentTime = next;
      setCurrentTime(next);
      savePlaybackPosition(track.episode_id, next, track.variant);
    },
    [duration, track]
  );

  const seekTo = useCallback(
    (seconds: number) => {
      const audio = audioRef.current;
      if (!audio || !track) return;
      const maxDur = Number.isFinite(audio.duration)
        ? audio.duration
        : duration;
      const clamped = Math.max(0, Math.min(maxDur || seconds, seconds));
      audio.currentTime = clamped;
      setCurrentTime(clamped);
      savePlaybackPosition(track.episode_id, clamped, track.variant);
    },
    [duration, track]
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
    isPlayingRef.current = isPlaying;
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

    const persistNow = () => {
      const audio = audioRef.current;
      if (!audio) return;
      savePlaybackPosition(track.episode_id, audio.currentTime, track.variant);
    };

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        persistNow();
        return;
      }
      if (document.visibilityState === "visible") {
        const audio = audioRef.current;
        const cached = urlCacheRef.current.get(trackCacheKey(track));
        if (audio && audio.paused && isCachedUrlStale(cached)) {
          void loadAndPlayEpisode(
            track,
            true,
            audio.currentTime || currentTime,
            false
          );
        }
      }
    };

    window.addEventListener("pagehide", persistNow);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("pagehide", persistNow);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [currentTime, isCachedUrlStale, loadAndPlayEpisode, track]);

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
          if (!audio) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
          if (pendingResumeTimeRef.current !== null) {
            const targetTime = pendingResumeTimeRef.current;
            pendingResumeTimeRef.current = null;
            if (
              !Number.isFinite(audio.duration) ||
              targetTime < audio.duration - 2
            ) {
              audio.currentTime = targetTime;
              setCurrentTime(targetTime);
            }
          }
        }}
        onPlay={() => {
          isPlayingRef.current = true;
          setIsPlaying(true);
          onPlayingChange(true);
        }}
        onPause={() => {
          isPlayingRef.current = false;
          setIsPlaying(false);
          onPlayingChange(false);
          if (audioRef.current) {
            savePlaybackPosition(
              track.episode_id,
              audioRef.current.currentTime,
              track.variant
            );
          }
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (!audio) return;
          const nowSec = audio.currentTime;
          setCurrentTime(nowSec);
          const wholeSec = Math.floor(nowSec);
          if (wholeSec !== lastSavedSecRef.current) {
            lastSavedSecRef.current = wholeSec;
            savePlaybackPosition(track.episode_id, wholeSec, track.variant);
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          onPlayingChange(false);
          savePlaybackPosition(track.episode_id, 0, track.variant);
        }}
        onError={() => {
          if (errorRetriedKeyRef.current === trackKey) {
            setError("Audio playback failed. Tap Play to retry.");
            setIsPlaying(false);
            onPlayingChange(false);
            return;
          }
          errorRetriedKeyRef.current = trackKey;
          const resumeAt = audioRef.current?.currentTime || currentTime;
          void loadAndPlayEpisode(track, true, resumeAt, isPlayingRef.current);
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
