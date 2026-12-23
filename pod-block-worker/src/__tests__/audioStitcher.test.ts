import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
    buildFfmpegFilterScript,
    computeKeepSegments,
    parseFfmpegDuration,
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
        expect(script).toContain("[a0][a1]concat=n=2:v=0:a=1[out]");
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
});
