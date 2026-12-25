import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasTimelineData,
  mapCleanToOriginal,
  mapOriginalToClean,
  mapPlaybackPosition,
  type EpisodeTimeline,
} from "../src/utils/timeline.ts";

describe("timeline position mapping", () => {
  // Original episode: 0..600s
  // Pre-roll ad:  0..30s
  // Content 1:   30..300s (270s -> clean 0..270s)
  // Mid-roll ad: 300..360s (60s)
  // Content 2:   360..570s (210s -> clean 270..480s)
  // Post-roll:   570..600s (30s)
  const keptTimeline: EpisodeTimeline = {
    keptSegments: [
      { startSeconds: 30, endSeconds: 300 },
      { startSeconds: 360, endSeconds: 570 },
    ],
  };

  it("maps clean -> original accurately across pre-roll, mid-roll, and post-roll ads", () => {
    assert.equal(mapCleanToOriginal(0, keptTimeline), 30);
    assert.equal(mapCleanToOriginal(100, keptTimeline), 130);
    assert.equal(mapCleanToOriginal(269.5, keptTimeline), 299.5);
    assert.equal(mapCleanToOriginal(270, keptTimeline), 360);
    assert.equal(mapCleanToOriginal(300, keptTimeline), 390);
    assert.equal(mapCleanToOriginal(480, keptTimeline), 570);
    // Slight MP3 padding past kept sum clamps cleanly to end of last kept segment
    assert.equal(mapCleanToOriginal(481.2, keptTimeline), 570);
  });

  it("maps original -> clean accurately for content and ad breaks", () => {
    // Inside pre-roll ad -> start of clean content
    assert.equal(mapOriginalToClean(0, keptTimeline), 0);
    assert.equal(mapOriginalToClean(15, keptTimeline), 0);
    // Start & interior of content 1
    assert.equal(mapOriginalToClean(30, keptTimeline), 0);
    assert.equal(mapOriginalToClean(130, keptTimeline), 100);
    assert.equal(mapOriginalToClean(300, keptTimeline), 270);
    // Inside mid-roll ad -> splice point where content 2 resumes
    assert.equal(mapOriginalToClean(330, keptTimeline), 270);
    assert.equal(mapOriginalToClean(359.9, keptTimeline), 270);
    // Start & interior of content 2
    assert.equal(mapOriginalToClean(360, keptTimeline), 270);
    assert.equal(mapOriginalToClean(390, keptTimeline), 300);
    assert.equal(mapOriginalToClean(570, keptTimeline), 480);
    // Inside post-roll ad -> end of clean audio
    assert.equal(mapOriginalToClean(585, keptTimeline), 480);
    assert.equal(mapOriginalToClean(600, keptTimeline), 480);
  });

  it("round-trips clean -> original -> clean identically across the entire clean timeline", () => {
    for (const cleanSec of [0, 1.25, 100, 269.99, 270, 270.01, 350, 479.5, 480]) {
      const orig = mapPlaybackPosition(cleanSec, "clean", "original", keptTimeline);
      const back = mapPlaybackPosition(orig, "original", "clean", keptTimeline);
      assert.equal(back, cleanSec);
    }
  });

  it("falls back to adIntervals when keptSegments is absent", () => {
    const adOnlyTimeline: EpisodeTimeline = {
      keptSegments: null,
      adIntervals: [
        { startSeconds: 300, endSeconds: 360 },
        { startSeconds: 0, endSeconds: 30 },
        // overlapping ad interval to verify defensive merging
        { startSeconds: 350, endSeconds: 380 },
      ],
    };

    // Merged ads: [0, 30] and [300, 380]
    assert.equal(mapCleanToOriginal(0, adOnlyTimeline), 30);
    assert.equal(mapCleanToOriginal(100, adOnlyTimeline), 130);
    assert.equal(mapCleanToOriginal(270, adOnlyTimeline), 380);
    assert.equal(mapCleanToOriginal(300, adOnlyTimeline), 410);

    assert.equal(mapOriginalToClean(15, adOnlyTimeline), 0);
    assert.equal(mapOriginalToClean(130, adOnlyTimeline), 100);
    assert.equal(mapOriginalToClean(340, adOnlyTimeline), 270);
    assert.equal(mapOriginalToClean(410, adOnlyTimeline), 300);
  });

  it("prefers keptSegments over adIntervals when both are present", () => {
    // keptSegments reflects silence-snapped edges (+2s difference)
    const both: EpisodeTimeline = {
      keptSegments: [
        { startSeconds: 0, endSeconds: 102 },
        { startSeconds: 162, endSeconds: 500 },
      ],
      adIntervals: [{ startSeconds: 100, endSeconds: 160 }],
    };

    assert.equal(mapCleanToOriginal(101, both), 101);
    assert.equal(mapCleanToOriginal(105, both), 165);
    assert.equal(mapOriginalToClean(165, both), 105);
  });

  it("handles episodes with zero ads, missing timeline, same variant, and invalid inputs", () => {
    assert.equal(
      mapPlaybackPosition(123.45, "clean", "original", {
        keptSegments: [{ startSeconds: 0, endSeconds: 600 }],
      }),
      123.45
    );
    assert.equal(
      mapPlaybackPosition(123.45, "clean", "original", { adIntervals: [] }),
      123.45
    );
    assert.equal(mapPlaybackPosition(123.45, "clean", "original", null), 123.45);
    assert.equal(mapPlaybackPosition(123.45, "clean", "clean", keptTimeline), 123.45);
    assert.equal(mapPlaybackPosition(-5, "clean", "original", keptTimeline), 30);
    assert.equal(mapPlaybackPosition(Number.NaN, "original", "clean", keptTimeline), 0);
  });

  it("detects when usable timeline metadata is present", () => {
    assert.equal(hasTimelineData(null), false);
    assert.equal(hasTimelineData({}), false);
    assert.equal(hasTimelineData({ keptSegments: null, adIntervals: null }), false);
    assert.equal(hasTimelineData({ keptSegments: [] }), false);
    assert.equal(hasTimelineData({ keptSegments: [{ startSeconds: 0, endSeconds: 10 }] }), true);
    assert.equal(hasTimelineData({ keptSegments: null, adIntervals: [] }), true);
  });
});
