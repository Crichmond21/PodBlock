import { execFile } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import * as fs from "fs";
import * as path from "path";
import { AdInterval, AudioKeepSegment } from "../types/episode";

export interface ComputeKeepSegmentsOptions {
    minConfidence?: "high" | "medium" | "low";
    mergeGapSeconds?: number;
    minKeepDurationSeconds?: number;
}

export interface KeepSegmentsResult {
    keepSegments: AudioKeepSegment[];
    mergedAdIntervals: Array<{ startSeconds: number; endSeconds: number }>;
    keptDurationSeconds: number;
    removedDurationSeconds: number;
}

const CONFIDENCE_RANK: Record<AdInterval["confidence"], number> = {
    high: 3,
    medium: 2,
    low: 1,
};

/**
 * Computes the complement of `adIntervals` within `[0, totalDurationSeconds]`,
 * returning sorted non-ad segments to keep and stitch together.
 */
export function computeKeepSegments(
    totalDurationSeconds: number,
    adIntervals: AdInterval[],
    options: ComputeKeepSegmentsOptions = {}
): KeepSegmentsResult {
    if (!Number.isFinite(totalDurationSeconds) || totalDurationSeconds <= 0) {
        throw new Error(`Invalid totalDurationSeconds: ${totalDurationSeconds}`);
    }

    const minConfidence = options.minConfidence ?? "low";
    const minRank = CONFIDENCE_RANK[minConfidence];
    const mergeGapSeconds = options.mergeGapSeconds ?? 0.5;
    const minKeepDurationSeconds = options.minKeepDurationSeconds ?? 0.25;

    const clampedAds = adIntervals
        .filter((ad) => CONFIDENCE_RANK[ad.confidence] >= minRank)
        .map((ad) => ({
            startSeconds: Math.max(0, Math.min(totalDurationSeconds, ad.startSeconds)),
            endSeconds: Math.max(0, Math.min(totalDurationSeconds, ad.endSeconds)),
        }))
        .filter((ad) => ad.endSeconds > ad.startSeconds)
        .sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);

    const mergedAdIntervals: Array<{ startSeconds: number; endSeconds: number }> = [];
    for (const ad of clampedAds) {
        const prev = mergedAdIntervals[mergedAdIntervals.length - 1];
        if (!prev || ad.startSeconds > prev.endSeconds + mergeGapSeconds) {
            mergedAdIntervals.push({ ...ad });
        } else {
            prev.endSeconds = Math.max(prev.endSeconds, ad.endSeconds);
        }
    }

    const keepSegments: AudioKeepSegment[] = [];
    let cursor = 0;

    for (const ad of mergedAdIntervals) {
        if (ad.startSeconds - cursor >= minKeepDurationSeconds) {
            keepSegments.push({
                startSeconds: Number(cursor.toFixed(3)),
                endSeconds: Number(ad.startSeconds.toFixed(3)),
            });
        }
        cursor = Math.max(cursor, ad.endSeconds);
    }

    if (totalDurationSeconds - cursor >= minKeepDurationSeconds) {
        keepSegments.push({
            startSeconds: Number(cursor.toFixed(3)),
            endSeconds: Number(totalDurationSeconds.toFixed(3)),
        });
    }

    if (keepSegments.length === 0) {
        throw new Error(
            "Ad removal would eliminate the entire audio file (no keep segments remaining)"
        );
    }

    const keptDurationSeconds = Number(
        keepSegments
            .reduce((sum, seg) => sum + (seg.endSeconds - seg.startSeconds), 0)
            .toFixed(3)
    );
    const removedDurationSeconds = Number(
        Math.max(0, totalDurationSeconds - keptDurationSeconds).toFixed(3)
    );

    return {
        keepSegments,
        mergedAdIntervals,
        keptDurationSeconds,
        removedDurationSeconds,
    };
}

/**
 * Parses `Duration: HH:MM:SS.xx` from ffmpeg stderr output.
 */
export function parseFfmpegDuration(stderr: string): number {
    const match = stderr.match(/Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if (!match) {
        throw new Error("Could not determine audio duration from ffmpeg output");
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    return Number((hours * 3600 + minutes * 60 + seconds).toFixed(3));
}

function getFfmpegBinary(): string {
    if (!ffmpegStatic) {
        throw new Error("ffmpeg-static binary path is not available");
    }
    return ffmpegStatic;
}

/**
 * Probes an audio file's duration in seconds using ffmpeg-static without decoding the file.
 */
export async function probeAudioDurationSeconds(audioPath: string): Promise<number> {
    const ffmpegBin = getFfmpegBinary();

    return new Promise((resolve, reject) => {
        execFile(ffmpegBin, ["-hide_banner", "-i", audioPath], (error, _stdout, stderr) => {
            // `ffmpeg -i <file>` without an output exits non-zero after printing stream metadata
            try {
                resolve(parseFfmpegDuration(stderr));
            } catch (parseErr) {
                reject(
                    parseErr instanceof Error
                        ? new Error(`${parseErr.message} (exec error: ${error?.message ?? "none"})`)
                        : parseErr
                );
            }
        });
    });
}

/**
 * Builds an ffmpeg filter_complex script that trims each kept segment, applies short
 * edge fades at internal splice points to prevent clicks, and concatenates them cleanly.
 */
export function buildFfmpegFilterScript(
    keepSegments: AudioKeepSegment[],
    edgeFadeSeconds: number = 0.015
): string {
    const chains: string[] = [];
    const outputLabels: string[] = [];

    keepSegments.forEach((seg, idx) => {
        const label = `[a${idx}]`;
        const segDuration = seg.endSeconds - seg.startSeconds;
        const filters = [
            `atrim=start=${seg.startSeconds.toFixed(3)}:end=${seg.endSeconds.toFixed(3)}`,
            "asetpts=PTS-STARTPTS",
        ];

        // Apply short fades only on internal cut edges (not the episode's natural start/end)
        if (edgeFadeSeconds > 0 && segDuration > edgeFadeSeconds * 3) {
            if (idx > 0) {
                filters.push(`afade=t=in:st=0:d=${edgeFadeSeconds.toFixed(3)}`);
            }
            if (idx < keepSegments.length - 1) {
                const fadeOutStart = Math.max(0, segDuration - edgeFadeSeconds);
                filters.push(
                    `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${edgeFadeSeconds.toFixed(3)}`
                );
            }
        }

        chains.push(`[0:a]${filters.join(",")}${label}`);
        outputLabels.push(label);
    });

    chains.push(`${outputLabels.join("")}concat=n=${keepSegments.length}:v=0:a=1[out]`);
    return chains.join(";\n");
}

/**
 * Creates a clean MP3 with ad intervals removed. If there is only a single full-duration
 * segment (no ads to remove), copies the original MP3 directly without re-encoding.
 */
export async function stitchCleanAudio(
    inputPath: string,
    outputPath: string,
    keepSegments: AudioKeepSegment[],
    totalDurationSeconds: number
): Promise<void> {
    if (
        keepSegments.length === 1 &&
        keepSegments[0].startSeconds <= 0.01 &&
        Math.abs(keepSegments[0].endSeconds - totalDurationSeconds) <= 0.5
    ) {
        fs.copyFileSync(inputPath, outputPath);
        return;
    }

    const ffmpegBin = getFfmpegBinary();
    const filterScriptPath = path.join(
        path.dirname(outputPath),
        `${path.basename(outputPath, path.extname(outputPath))}_filter.txt`
    );

    const filterScript = buildFfmpegFilterScript(keepSegments);
    fs.writeFileSync(filterScriptPath, filterScript, "utf-8");

    try {
        await new Promise<void>((resolve, reject) => {
            execFile(
                ffmpegBin,
                [
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    inputPath,
                    "-filter_complex_script",
                    filterScriptPath,
                    "-map",
                    "[out]",
                    "-vn",
                    "-map_metadata",
                    "0",
                    "-c:a",
                    "libmp3lame",
                    "-q:a",
                    "4",
                    outputPath,
                ],
                { maxBuffer: 10 * 1024 * 1024 },
                (error, _stdout, stderr) => {
                    if (error) {
                        reject(
                            new Error(
                                `ffmpeg ad-stitch failed: ${stderr || error.message}`
                            )
                        );
                        return;
                    }
                    resolve();
                }
            );
        });
    } finally {
        if (fs.existsSync(filterScriptPath)) {
            fs.unlinkSync(filterScriptPath);
        }
    }
}
