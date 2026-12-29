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

export interface SilenceSpan {
    startSeconds: number;
    endSeconds: number;
    midpointSeconds: number;
    durationSeconds: number;
}

/**
 * Parses `ffmpeg -af silencedetect` stderr lines into absolute silence spans.
 */
export function parseFfmpegSilenceOutput(
    stderr: string,
    windowStartSeconds: number = 0
): SilenceSpan[] {
    const spans: SilenceSpan[] = [];
    let pendingStart: number | null = null;

    for (const line of stderr.split(/\r?\n/)) {
        const startMatch = line.match(/silence_start:\s*([-+]?\d+(?:\.\d+)?)/);
        if (startMatch) {
            const val = Number(startMatch[1]);
            if (Number.isFinite(val)) {
                pendingStart = Math.max(0, windowStartSeconds + val);
            }
            continue;
        }

        const endMatch = line.match(
            /silence_end:\s*([-+]?\d+(?:\.\d+)?)(?:\s*\|\s*silence_duration:\s*([-+]?\d+(?:\.\d+)?))?/
        );
        if (endMatch) {
            const endSec = Math.max(0, windowStartSeconds + Number(endMatch[1]));
            const parsedDur =
                endMatch[2] !== undefined ? Number(endMatch[2]) : undefined;
            const startSec =
                pendingStart !== null
                    ? pendingStart
                    : parsedDur !== undefined
                    ? Math.max(0, endSec - parsedDur)
                    : endSec;
            const durationSeconds = Number(
                Math.max(0, parsedDur ?? endSec - startSec).toFixed(3)
            );
            if (Number.isFinite(endSec) && endSec > startSec) {
                spans.push({
                    startSeconds: Number(startSec.toFixed(3)),
                    endSeconds: Number(endSec.toFixed(3)),
                    midpointSeconds: Number(((startSec + endSec) / 2).toFixed(3)),
                    durationSeconds,
                });
            }
            pendingStart = null;
        }
    }

    return spans;
}

/**
 * Picks the silence midpoint closest to `edgeSeconds` within `maxSnapSeconds`.
 */
export function pickClosestSilenceMidpoint(
    edgeSeconds: number,
    silences: SilenceSpan[],
    maxSnapSeconds: number
): number | undefined {
    let best: SilenceSpan | undefined;
    let bestDist = Infinity;

    for (const span of silences) {
        const dist = Math.abs(span.midpointSeconds - edgeSeconds);
        if (dist > maxSnapSeconds) continue;
        if (
            dist < bestDist - 1e-6 ||
            (Math.abs(dist - bestDist) <= 1e-6 &&
                best &&
                span.durationSeconds > best.durationSeconds)
        ) {
            best = span;
            bestDist = dist;
        }
    }

    return best ? Number(best.midpointSeconds.toFixed(3)) : undefined;
}

/**
 * Probes a short local window around `centerSeconds` using ffmpeg `silencedetect`
 * so boundary snapping decodes only a few seconds instead of the full MP3.
 */
export async function detectSilenceNearTimestamp(
    inputPath: string,
    centerSeconds: number,
    windowRadiusSeconds: number,
    options: {
        noiseThresholdDb?: number;
        minSilenceDurationSeconds?: number;
    } = {}
): Promise<SilenceSpan[]> {
    const ffmpegBin = getFfmpegBinary();
    const noiseDb = options.noiseThresholdDb ?? -35;
    const minDur = options.minSilenceDurationSeconds ?? 0.18;

    const windowStart = Math.max(0, centerSeconds - windowRadiusSeconds);
    const windowDuration = Math.max(
        0.5,
        centerSeconds + windowRadiusSeconds - windowStart
    );

    return new Promise((resolve, reject) => {
        execFile(
            ffmpegBin,
            [
                "-hide_banner",
                "-ss",
                windowStart.toFixed(3),
                "-t",
                windowDuration.toFixed(3),
                "-i",
                inputPath,
                "-af",
                `silencedetect=n=${noiseDb}dB:d=${minDur}`,
                "-f",
                "null",
                "-",
            ],
            { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 },
            (error, _stdout, stderr) => {
                if (error && !stderr?.includes("Output #0")) {
                    reject(
                        new Error(
                            `ffmpeg silencedetect failed: ${stderr || error.message}`
                        )
                    );
                    return;
                }
                resolve(parseFfmpegSilenceOutput(stderr ?? "", windowStart));
            }
        );
    });
}

export interface SpeechSegmentBound {
    start: number;
    end: number;
    text?: string;
}

export interface SnapAdIntervalsOptions {
    maxSnapSeconds?: number;
    /**
     * When `speechSegments` shows a non-speech gap >= 2.5s immediately after an ad's
     * spoken end (e.g. a sponsor music bed fading out before episode audio resumes),
     * allows snapping `endSeconds` forward to the earliest silence midpoint within
     * `maxFadeOutSnapSeconds` (default 5.0s), strictly before the next spoken segment.
     */
    maxFadeOutSnapSeconds?: number;
    speechSegments?: SpeechSegmentBound[];
    noiseThresholdDb?: number;
    minSilenceDurationSeconds?: number;
    minConfidence?: "high" | "medium" | "low";
    detectSilenceFn?: (
        inputPath: string,
        centerSeconds: number,
        windowRadiusSeconds: number
    ) => Promise<SilenceSpan[]>;
}

const NON_SPEECH_MARKER_PATTERN =
    /^(?:[♪♫\s.,!?-]+|\[(?:music|applause|laughter|silence|blank_audio)\]|\((?:music|applause|laughter|silence)\))$/i;

function isSpokenSegment(seg: SpeechSegmentBound): boolean {
    if (seg.text === undefined) return true;
    const trimmed = seg.text.trim();
    if (!trimmed) return false;
    return !NON_SPEECH_MARKER_PATTERN.test(trimmed);
}

function findNextSpeechStartSeconds(
    edgeSeconds: number,
    speechSegments?: SpeechSegmentBound[]
): number | undefined {
    if (!speechSegments || speechSegments.length === 0) return undefined;
    let earliest: number | undefined;
    for (const seg of speechSegments) {
        if (!isSpokenSegment(seg)) continue;
        if (seg.start >= edgeSeconds - 0.15) {
            if (earliest === undefined || seg.start < earliest) {
                earliest = seg.start;
            }
        }
    }
    return earliest;
}

export function pickEarliestForwardSilenceMidpoint(
    edgeSeconds: number,
    silences: SilenceSpan[],
    maxForwardSeconds: number,
    maxAllowedSeconds: number
): number | undefined {
    const upperBound = Math.min(edgeSeconds + maxForwardSeconds, maxAllowedSeconds);
    if (upperBound <= edgeSeconds) return undefined;

    let earliest: SilenceSpan | undefined;
    for (const span of silences) {
        if (span.startSeconds < edgeSeconds - 0.1) continue;
        if (span.midpointSeconds < edgeSeconds || span.midpointSeconds > upperBound) {
            continue;
        }
        if (!earliest || span.midpointSeconds < earliest.midpointSeconds) {
            earliest = span;
        }
    }

    return earliest ? Number(earliest.midpointSeconds.toFixed(3)) : undefined;
}

/**
 * Refines LLM/Whisper ad boundaries by snapping non-zero start/end edges to the
 * nearest quiet pause midpoint detected in the actual audio stream (`±maxSnapSeconds`).
 * When `speechSegments` reveals a non-speech gap after an ad (e.g. fading sponsor music
 * bed) and no immediate silence exists, probes forward up to `maxFadeOutSnapSeconds`
 * (strictly before the next spoken line) to land cleanly on the fade-out silence.
 * Falls back cleanly to original timestamps if silence detection finds no pause or fails.
 */
export async function snapAdIntervalsToSilence(
    inputPath: string,
    totalDurationSeconds: number,
    adIntervals: AdInterval[],
    options: SnapAdIntervalsOptions = {}
): Promise<AdInterval[]> {
    const maxSnapSeconds = options.maxSnapSeconds ?? 2.0;
    const maxFadeOutSnapSeconds = options.maxFadeOutSnapSeconds ?? 5.0;
    const minConfidence = options.minConfidence ?? "low";
    const minRank = CONFIDENCE_RANK[minConfidence];
    const probeRadius = maxSnapSeconds + 0.75;
    const detectFn =
        options.detectSilenceFn ??
        ((file, center, radius) =>
            detectSilenceNearTimestamp(file, center, radius, {
                noiseThresholdDb: options.noiseThresholdDb,
                minSilenceDurationSeconds: options.minSilenceDurationSeconds,
            }));

    const snapped: AdInterval[] = [];

    for (const ad of adIntervals) {
        if (CONFIDENCE_RANK[ad.confidence] < minRank) {
            snapped.push(ad);
            continue;
        }

        let startSeconds = ad.startSeconds;
        let endSeconds = ad.endSeconds;

        if (startSeconds > 0.25) {
            try {
                const silences = await detectFn(inputPath, startSeconds, probeRadius);
                const candidate = pickClosestSilenceMidpoint(
                    startSeconds,
                    silences,
                    maxSnapSeconds
                );
                if (candidate !== undefined && candidate < endSeconds - 0.5) {
                    startSeconds = candidate;
                }
            } catch (err) {
                console.warn(
                    `Silence snap failed near start=${startSeconds}s; keeping original boundary:`,
                    err instanceof Error ? err.message : err
                );
            }
        }

        if (endSeconds < totalDurationSeconds - 0.5) {
            try {
                const nextSpeechStart = findNextSpeechStartSeconds(
                    endSeconds,
                    options.speechSegments
                );
                const hasPostAdMusicGap =
                    nextSpeechStart !== undefined &&
                    nextSpeechStart - endSeconds >= 2.5 &&
                    maxFadeOutSnapSeconds > maxSnapSeconds;

                const silences = await detectFn(inputPath, endSeconds, probeRadius);
                const rawCandidate = pickClosestSilenceMidpoint(
                    endSeconds,
                    silences,
                    maxSnapSeconds
                );

                // When a sponsor music bed fades out into a long non-speech gap, avoid
                // snapping backward into the final spoken word if a dip preceded endSeconds.
                const usableStandardCandidate =
                    rawCandidate !== undefined &&
                    (!hasPostAdMusicGap || rawCandidate >= endSeconds - 0.35)
                        ? rawCandidate
                        : undefined;

                let chosenEnd = usableStandardCandidate;

                if (chosenEnd === undefined && hasPostAdMusicGap && nextSpeechStart !== undefined) {
                    const maxAllowed = Math.min(totalDurationSeconds, nextSpeechStart - 0.25);
                    chosenEnd = pickEarliestForwardSilenceMidpoint(
                        endSeconds,
                        silences,
                        maxFadeOutSnapSeconds,
                        maxAllowed
                    );

                    if (chosenEnd === undefined && maxAllowed > endSeconds + maxSnapSeconds) {
                        const fadeWindowEnd = Math.min(
                            totalDurationSeconds,
                            Math.min(endSeconds + maxFadeOutSnapSeconds, maxAllowed) + 0.75
                        );
                        const fadeCenter = (endSeconds + fadeWindowEnd) / 2;
                        const fadeRadius = Math.max(0.5, (fadeWindowEnd - endSeconds) / 2);
                        const fadeSilences = await detectFn(inputPath, fadeCenter, fadeRadius);
                        chosenEnd = pickEarliestForwardSilenceMidpoint(
                            endSeconds,
                            fadeSilences,
                            maxFadeOutSnapSeconds,
                            maxAllowed
                        );
                    }
                }

                if (
                    chosenEnd !== undefined &&
                    chosenEnd > startSeconds + 0.5 &&
                    chosenEnd <= totalDurationSeconds
                ) {
                    endSeconds = chosenEnd;
                }
            } catch (err) {
                console.warn(
                    `Silence snap failed near end=${endSeconds}s; keeping original boundary:`,
                    err instanceof Error ? err.message : err
                );
            }
        }

        snapped.push({
            ...ad,
            startSeconds,
            endSeconds,
        });
    }

    return snapped;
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

    // Repack concatenated audio into fresh, fixed-size 1152-sample frames so
    // libmp3lame never receives a short/unpadded AVFrame sliced by atrim.
    chains.push(
        `${outputLabels.join("")}concat=n=${keepSegments.length}:v=0:a=1,aresample=async=1:first_pts=0,asetnsamples=n=1152:p=1[out]`
    );
    return chains.join(";\n");
}

export interface StitchCleanAudioOptions {
    runFfmpeg?: (args: string[]) => Promise<void>;
}

function defaultRunFfmpeg(args: string[]): Promise<void> {
    const ffmpegBin = getFfmpegBinary();
    return new Promise<void>((resolve, reject) => {
        execFile(
            ffmpegBin,
            args,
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
}

/**
 * Creates a clean MP3 with ad intervals removed. If there is only a single full-duration
 * segment (no ads to remove), copies the original MP3 directly without re-encoding.
 * Falls back to an intermediate PCM WAV render if direct libmp3lame encoding fails.
 */
export async function stitchCleanAudio(
    inputPath: string,
    outputPath: string,
    keepSegments: AudioKeepSegment[],
    totalDurationSeconds: number,
    options: StitchCleanAudioOptions = {}
): Promise<void> {
    if (
        keepSegments.length === 1 &&
        keepSegments[0].startSeconds <= 0.01 &&
        Math.abs(keepSegments[0].endSeconds - totalDurationSeconds) <= 0.5
    ) {
        fs.copyFileSync(inputPath, outputPath);
        return;
    }

    const runFfmpeg = options.runFfmpeg ?? defaultRunFfmpeg;
    const outputBase = path.basename(outputPath, path.extname(outputPath));
    const outputDir = path.dirname(outputPath);
    const filterScriptPath = path.join(outputDir, `${outputBase}_filter.txt`);
    const fallbackWavPath = path.join(outputDir, `${outputBase}_fallback.wav`);

    const filterScript = buildFfmpegFilterScript(keepSegments);
    fs.writeFileSync(filterScriptPath, filterScript, "utf-8");

    try {
        try {
            await runFfmpeg([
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
            ]);
        } catch (directError) {
            console.warn(
                "Direct MP3 ad-stitch failed; retrying via intermediate PCM WAV:",
                directError instanceof Error ? directError.message : directError
            );
            await runFfmpeg([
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
                "-c:a",
                "pcm_s16le",
                fallbackWavPath,
            ]);
            await runFfmpeg([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                inputPath,
                "-i",
                fallbackWavPath,
                "-map",
                "1:a",
                "-vn",
                "-map_metadata",
                "0",
                "-c:a",
                "libmp3lame",
                "-q:a",
                "4",
                outputPath,
            ]);
        }
    } finally {
        if (fs.existsSync(filterScriptPath)) {
            fs.unlinkSync(filterScriptPath);
        }
        if (fs.existsSync(fallbackWavPath)) {
            fs.unlinkSync(fallbackWavPath);
        }
    }
}
