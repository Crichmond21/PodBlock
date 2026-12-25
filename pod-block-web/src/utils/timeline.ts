import type { AudioKeepSegment, AudioVariant } from "../types";

export interface TimeInterval {
  startSeconds: number;
  endSeconds: number;
}

export interface EpisodeTimeline {
  keptSegments?: AudioKeepSegment[] | null;
  adIntervals?: TimeInterval[] | null;
}

function roundSeconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(3));
}

function normalizeDisjointIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const valid = intervals
    .filter(
      (seg) =>
        Number.isFinite(seg.startSeconds) &&
        Number.isFinite(seg.endSeconds) &&
        seg.endSeconds > Math.max(0, seg.startSeconds)
    )
    .map((seg) => ({
      startSeconds: Math.max(0, seg.startSeconds),
      endSeconds: seg.endSeconds,
    }))
    .sort(
      (a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds
    );

  const merged: TimeInterval[] = [];
  for (const seg of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || seg.startSeconds > prev.endSeconds) {
      merged.push({ ...seg });
    } else {
      prev.endSeconds = Math.max(prev.endSeconds, seg.endSeconds);
    }
  }
  return merged;
}

export function hasTimelineData(
  timeline: EpisodeTimeline | null | undefined
): boolean {
  if (!timeline) return false;
  if (Array.isArray(timeline.keptSegments) && timeline.keptSegments.length > 0) {
    return true;
  }
  if (Array.isArray(timeline.adIntervals)) {
    return true;
  }
  return false;
}

/**
 * Maps a timestamp from the ad-free ("clean") audio timeline to the
 * corresponding timestamp in the unedited ("original") audio timeline.
 */
export function mapCleanToOriginal(
  cleanSeconds: number,
  timeline: EpisodeTimeline
): number {
  const t = Number.isFinite(cleanSeconds) ? Math.max(0, cleanSeconds) : 0;

  if (Array.isArray(timeline.keptSegments) && timeline.keptSegments.length > 0) {
    const segments = normalizeDisjointIntervals(timeline.keptSegments);
    if (segments.length > 0) {
      let cleanCursor = 0;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const segDur = seg.endSeconds - seg.startSeconds;
        const segCleanEnd = cleanCursor + segDur;
        if (t < segCleanEnd) {
          return roundSeconds(seg.startSeconds + (t - cleanCursor));
        }
        if (i === segments.length - 1) {
          return roundSeconds(seg.endSeconds);
        }
        cleanCursor = segCleanEnd;
      }
    }
  }

  if (Array.isArray(timeline.adIntervals) && timeline.adIntervals.length > 0) {
    const ads = normalizeDisjointIntervals(timeline.adIntervals);
    let orig = t;
    for (const ad of ads) {
      if (ad.startSeconds <= orig) {
        orig += ad.endSeconds - ad.startSeconds;
      } else {
        break;
      }
    }
    return roundSeconds(orig);
  }

  return roundSeconds(t);
}

/**
 * Maps a timestamp from the unedited ("original") audio timeline to the
 * corresponding timestamp in the ad-free ("clean") audio timeline.
 *
 * If `originalSeconds` falls inside a removed ad break, maps to the splice point
 * where the podcast content resumes in the clean audio.
 */
export function mapOriginalToClean(
  originalSeconds: number,
  timeline: EpisodeTimeline
): number {
  const t = Number.isFinite(originalSeconds) ? Math.max(0, originalSeconds) : 0;

  if (Array.isArray(timeline.keptSegments) && timeline.keptSegments.length > 0) {
    const segments = normalizeDisjointIntervals(timeline.keptSegments);
    if (segments.length > 0) {
      let cleanCursor = 0;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (t < seg.startSeconds) {
          return roundSeconds(cleanCursor);
        }
        if (t <= seg.endSeconds) {
          return roundSeconds(cleanCursor + (t - seg.startSeconds));
        }
        cleanCursor += seg.endSeconds - seg.startSeconds;
      }
      return roundSeconds(cleanCursor);
    }
  }

  if (Array.isArray(timeline.adIntervals) && timeline.adIntervals.length > 0) {
    const ads = normalizeDisjointIntervals(timeline.adIntervals);
    let removed = 0;
    for (const ad of ads) {
      if (ad.endSeconds <= t) {
        removed += ad.endSeconds - ad.startSeconds;
      } else if (ad.startSeconds < t) {
        removed += t - ad.startSeconds;
        break;
      } else {
        break;
      }
    }
    return roundSeconds(Math.max(0, t - removed));
  }

  return roundSeconds(t);
}

/**
 * Maps a playback timestamp when switching between "clean" and "original" audio variants.
 */
export function mapPlaybackPosition(
  seconds: number,
  fromVariant: AudioVariant,
  toVariant: AudioVariant,
  timeline: EpisodeTimeline | null | undefined
): number {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (fromVariant === toVariant || !timeline) {
    return roundSeconds(safe);
  }
  return fromVariant === "clean"
    ? mapCleanToOriginal(safe, timeline)
    : mapOriginalToClean(safe, timeline);
}
