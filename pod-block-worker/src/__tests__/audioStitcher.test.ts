import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
    buildFfmpegFilterScript,
    computeKeepSegments,
    parseFfmpegDuration,
    parseFfmpegSilenceOutput,
    pickClosestSilenceMidpoint,
    snapAdIntervalsToSilence,
    stitchCleanAudio,
} from "../utils/audioStitcher";

describe("audioStitcher", () => {
    it("computes complement keep segments from ad intervals", () => {
        const res = computeKeepSegments(120, [
            {
                startSeconds: 10,
                endSeconds: 30,
                confidence: "high",
                adType: "host_read",
                reason: "Pre-mid ad",
            },
            {
                startSeconds: 70,
                endSeconds: 85,
                confidence: "medium",
                adType: "promo",
                reason: "Late ad",
            },
        ]);

        expect(res.keepSegments).toEqual([
            { startSeconds: 0, endSeconds: 10 },
            { startSeconds: 30, endSeconds: 70 },
            { startSeconds: 85, endSeconds: 120 },
        ]);
        expect(res.keptDurationSeconds).toBe(85);
        expect(res.removedDurationSeconds).toBe(35);
    });

    it("merges overlapping/adjacent ads and respects minConfidence", () => {
        const res = computeKeepSegments(
            100,
            [
                {
                    startSeconds: 10,
                    endSeconds: 20,
                    confidence: "high",
                    adType: "host_read",
                    reason: "Ad 1",
                },
                {
                    startSeconds: 20.3,
                    endSeconds: 30,
                    confidence: "high",
                    adType: "host_read",
                    reason: "Ad 2",
                },
                {
                    startSeconds: 50,
                    endSeconds: 60,
                    confidence: "low",
                    adType: "unknown",
                    reason: "Uncertain mention",
                },
            ],
            { minConfidence: "medium" }
        );

        expect(res.mergedAdIntervals).toEqual([{ startSeconds: 10, endSeconds: 30 }]);
        expect(res.keepSegments).toEqual([
            { startSeconds: 0, endSeconds: 10 },
            { startSeconds: 30, endSeconds: 100 },
        ]);
    });

    it("returns full range when there are zero ads", () => {
        const res = computeKeepSegments(100, []);
        expect(res.keepSegments).toEqual([{ startSeconds: 0, endSeconds: 100 }]);
        expect(res.removedDurationSeconds).toBe(0);
    });

    it("throws when ads cover the entire episode", () => {
        expect(() =>
            computeKeepSegments(60, [
                {
                    startSeconds: 0,
                    endSeconds: 60,
                    confidence: "high",
                    adType: "unknown",
                    reason: "Full span",
                },
            ])
        ).toThrow(/no keep segments remaining/);
    });

    it("parses ffmpeg Duration line accurately", () => {
        const stderr = "Input #0, mp3, from 'a.mp3':\n  Duration: 01:52:11.08, start: 0.025057, bitrate: 160 kb/s";
        expect(parseFfmpegDuration(stderr)).toBe(6731.08);
    });

    it("builds filter_complex script with internal edge fades and concat", () => {
        const script = buildFfmpegFilterScript(
            [
                { startSeconds: 0, endSeconds: 10 },
                { startSeconds: 20, endSeconds: 40 },
            ],
            0.015
        );

        expect(script).toContain(
            "[0:a]atrim=start=0.000:end=10.000,asetpts=PTS-STARTPTS,afade=t=out:st=9.985:d=0.015[a0]"
        );
        expect(script).toContain(
            "[0:a]atrim=start=20.000:end=40.000,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.015[a1]"
        );
        expect(script).toContain(
            "[a0][a1]concat=n=2:v=0:a=1,aresample=async=1:first_pts=0,asetnsamples=n=1152:p=1[out]"
        );
    });

    it("falls back to intermediate PCM WAV encoding if direct libmp3lame stitch fails", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "podblock-stitch-fb-"));
        const inputPath = path.join(tmpDir, "in.mp3");
        const outputPath = path.join(tmpDir, "out.mp3");
        fs.writeFileSync(inputPath, Buffer.from("fake-mp3"));

        const calls: string[][] = [];
        const runFfmpeg = jest.fn(async (args: string[]) => {
            calls.push(args);
            if (calls.length === 1) {
                throw new Error(
                    "ffmpeg ad-stitch failed: [libmp3lame] inadequate AVFrame plane padding"
                );
            }
            if (calls.length === 2) {
                // Intermediate WAV output
                fs.writeFileSync(args[args.length - 1], Buffer.from("fake-wav"));
            }
            if (calls.length === 3) {
                fs.writeFileSync(args[args.length - 1], Buffer.from("clean-mp3"));
            }
        });

        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
            await stitchCleanAudio(
                inputPath,
                outputPath,
                [
                    { startSeconds: 0, endSeconds: 10.123 },
                    { startSeconds: 30.456, endSeconds: 60 },
                ],
                60,
                { runFfmpeg }
            );

            expect(calls).toHaveLength(3);
            expect(calls[0]).toContain("libmp3lame");
            expect(calls[1]).toContain("pcm_s16le");
            expect(calls[2]).toContain("libmp3lame");
            expect(calls[2]).toContain("1:a");
            expect(fs.readFileSync(outputPath).toString()).toBe("clean-mp3");
            // Temp filter script and fallback WAV are cleaned up
            expect(fs.existsSync(path.join(tmpDir, "out_filter.txt"))).toBe(false);
            expect(fs.existsSync(path.join(tmpDir, "out_fallback.wav"))).toBe(false);
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("copies original file directly when no ads are cut", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "podblock-stitch-test-"));
        try {
            const inputPath = path.join(tmpDir, "in.mp3");
            const outputPath = path.join(tmpDir, "out.mp3");
            fs.writeFileSync(inputPath, Buffer.from("fake-mp3-bytes"));

            await stitchCleanAudio(
                inputPath,
                outputPath,
                [{ startSeconds: 0, endSeconds: 100 }],
                100
            );

            expect(fs.readFileSync(outputPath).toString()).toBe("fake-mp3-bytes");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("parses ffmpeg silencedetect stderr relative to window start", () => {
        const stderr = [
            "[silencedetect @ 0x1] silence_start: 1.100",
            "[silencedetect @ 0x1] silence_end: 1.500 | silence_duration: 0.400",
            "[silencedetect @ 0x1] silence_start: 3.800",
            "[silencedetect @ 0x1] silence_end: 4.100 | silence_duration: 0.300",
        ].join("\n");

        expect(parseFfmpegSilenceOutput(stderr, 927.5)).toEqual([
            {
                startSeconds: 928.6,
                endSeconds: 929.0,
                midpointSeconds: 928.8,
                durationSeconds: 0.4,
            },
            {
                startSeconds: 931.3,
                endSeconds: 931.6,
                midpointSeconds: 931.45,
                durationSeconds: 0.3,
            },
        ]);
    });

    it("snaps ad edges to closest silence midpoints within bounds and falls back on errors", async () => {
        const ads = [
            {
                startSeconds: 0,
                endSeconds: 43.72,
                confidence: "high" as const,
                adType: "dynamic_insertion" as const,
                reason: "Pre-roll DAI",
            },
            {
                startSeconds: 929.92,
                endSeconds: 1052.47,
                confidence: "high" as const,
                adType: "host_read" as const,
                reason: "Ethos + LeafFilter",
            },
            {
                startSeconds: 1705.66,
                endSeconds: 1820.0,
                confidence: "high" as const,
                adType: "host_read" as const,
                reason: "Aura + Hagerty",
            },
        ];

        const detectMock = jest.fn(async (_path: string, center: number) => {
            if (Math.abs(center - 43.72) < 1) {
                return [
                    { startSeconds: 44.1, endSeconds: 44.7, midpointSeconds: 44.4, durationSeconds: 0.6 },
                ];
            }
            if (Math.abs(center - 929.92) < 1) {
                return [
                    { startSeconds: 929.1, endSeconds: 929.7, midpointSeconds: 929.4, durationSeconds: 0.6 },
                ];
            }
            if (Math.abs(center - 1052.47) < 1) {
                // Outside 2.0s maxSnapSeconds -> should not snap
                return [
                    { startSeconds: 1055.0, endSeconds: 1055.4, midpointSeconds: 1055.2, durationSeconds: 0.4 },
                ];
            }
            throw new Error("simulated probe failure");
        });

        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const snapped = await snapAdIntervalsToSilence("audio.mp3", 6805, ads, {
                maxSnapSeconds: 2.0,
                detectSilenceFn: detectMock,
            });

            // Start at 0s must stay 0s without probing; end 43.72s snaps to 44.4s
            expect(snapped[0].startSeconds).toBe(0);
            expect(snapped[0].endSeconds).toBe(44.4);

            // 929.92 snaps to 929.4; 1052.47 stays untouched (>2s away)
            expect(snapped[1].startSeconds).toBe(929.4);
            expect(snapped[1].endSeconds).toBe(1052.47);

            // Probe failures fall back gracefully
            expect(snapped[2].startSeconds).toBe(1705.66);
            expect(snapped[2].endSeconds).toBe(1820.0);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("pickClosestSilenceMidpoint ignores gaps outside maxSnapSeconds", () => {
        const silences = [
            { startSeconds: 9, endSeconds: 9.4, midpointSeconds: 9.2, durationSeconds: 0.4 },
            { startSeconds: 13.8, endSeconds: 14.2, midpointSeconds: 14.0, durationSeconds: 0.4 },
        ];
        expect(pickClosestSilenceMidpoint(10, silences, 2.0)).toBe(9.2);
        expect(pickClosestSilenceMidpoint(10, [silences[1]], 2.0)).toBeUndefined();
    });

    it("snaps endSeconds forward across a post-ad sponsor music fade-out only when speech does not resume yet", async () => {
        const ads = [
            {
                startSeconds: 87.0,
                endSeconds: 213.2,
                confidence: "high" as const,
                adType: "host_read" as const,
                sponsor: "Incogni, Maze",
                reason: "Host reads with sponsor music bed",
            },
        ];
        const speechSegments = [
            { start: 66.72, end: 69.08, text: "This is Noirnet Diaries." },
            { start: 209.92, end: 213.2, text: "Mazehq.com slash darknet." },
            { start: 214.0, end: 215.2, text: "♪♪" }, // pure music marker must be ignored
            { start: 230.96, end: 244.36, text: "It's a cold and dark Friday afternoon in December." },
        ];

        const detectMock = jest.fn(async (_path: string, center: number) => {
            if (Math.abs(center - 87.0) < 1) {
                return [
                    { startSeconds: 86.6, endSeconds: 87.09, midpointSeconds: 86.845, durationSeconds: 0.49 },
                ];
            }
            // Initial ±2.75s probe around 213.20 finds no silence because sponsor music bed fades out until 215.2s
            if (Math.abs(center - 213.2) < 1) {
                return [];
            }
            // Forward fade-out probe finds silence at 215.2..216.4 (midpoint 215.8) and later pause at 218.0
            return [
                { startSeconds: 215.2, endSeconds: 216.4, midpointSeconds: 215.8, durationSeconds: 1.2 },
                { startSeconds: 217.8, endSeconds: 218.2, midpointSeconds: 218.0, durationSeconds: 0.4 },
            ];
        });

        const snapped = await snapAdIntervalsToSilence("audio.mp3", 2233.47, ads, {
            maxSnapSeconds: 2.0,
            maxFadeOutSnapSeconds: 5.0,
            speechSegments,
            detectSilenceFn: detectMock,
        });

        expect(snapped[0].startSeconds).toBe(86.845);
        expect(snapped[0].endSeconds).toBe(215.8);
    });

    it("does NOT extend endSeconds into resumed episode speech when next spoken segment starts immediately", async () => {
        const ads = [
            {
                startSeconds: 80.0,
                endSeconds: 154.9,
                confidence: "high" as const,
                adType: "host_read" as const,
                sponsor: "TrueCar",
                reason: "Host read ending right before Q&A",
            },
        ];
        const speechSegments = [
            { start: 149.3, end: 154.9, text: "Link is in the show notes." },
            { start: 155.1, end: 162.9, text: "Here's a good question for Nick." },
        ];

        const detectMock = jest.fn(async (_path: string, center: number) => {
            if (Math.abs(center - 154.9) < 1) {
                // Only silence is 2.8s later inside Nick's resumed Q&A — must NOT snap to it
                return [
                    { startSeconds: 157.5, endSeconds: 157.9, midpointSeconds: 157.7, durationSeconds: 0.4 },
                ];
            }
            return [];
        });

        const snapped = await snapAdIntervalsToSilence("audio.mp3", 3600, ads, {
            maxSnapSeconds: 2.0,
            maxFadeOutSnapSeconds: 5.0,
            speechSegments,
            detectSilenceFn: detectMock,
        });

        expect(snapped[0].endSeconds).toBe(154.9);
    });
});
