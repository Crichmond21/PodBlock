import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
    parseWavInfo,
    chunkWavFile,
    extractWavChunk,
    normalizeWhisperOutput,
    mergeTranscriptions,
} from "../utils/audioChunker";

function buildPcmWav(
    sampleRate: number,
    numChannels: number,
    bitsPerSample: number,
    pcmData: Buffer,
    extraSubchunks: Array<{ id: string; data: Buffer }> = []
): Buffer {
    const blockAlign = (numChannels * bitsPerSample) / 8;
    const byteRate = sampleRate * blockAlign;

    const fmtPayload = Buffer.alloc(16);
    fmtPayload.writeUInt16LE(1, 0); // PCM
    fmtPayload.writeUInt16LE(numChannels, 2);
    fmtPayload.writeUInt32LE(sampleRate, 4);
    fmtPayload.writeUInt32LE(byteRate, 8);
    fmtPayload.writeUInt16LE(blockAlign, 12);
    fmtPayload.writeUInt16LE(bitsPerSample, 14);

    const makeSubchunk = (id: string, data: Buffer): Buffer => {
        const header = Buffer.alloc(8);
        header.write(id, 0, "ascii");
        header.writeUInt32LE(data.length, 4);
        const pad = data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
        return Buffer.concat([header, data, pad]);
    };

    const parts = [
        makeSubchunk("fmt ", fmtPayload),
        ...extraSubchunks.map((c) => makeSubchunk(c.id, c.data)),
        makeSubchunk("data", pcmData),
    ];

    const body = Buffer.concat(parts);
    const riffHeader = Buffer.alloc(12);
    riffHeader.write("RIFF", 0, "ascii");
    riffHeader.writeUInt32LE(4 + body.length, 4);
    riffHeader.write("WAVE", 8, "ascii");

    return Buffer.concat([riffHeader, body]);
}

describe("audioChunker", () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "podblock-wav-test-"));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("parses standard 44-byte WAV headers", () => {
        const pcm = Buffer.alloc(16000 * 2 * 2); // 2 seconds @ 16kHz mono 16-bit
        const wavPath = path.join(tmpDir, "standard.wav");
        fs.writeFileSync(wavPath, buildPcmWav(16000, 1, 16, pcm));

        const info = parseWavInfo(wavPath);
        expect(info.sampleRate).toBe(16000);
        expect(info.numChannels).toBe(1);
        expect(info.blockAlign).toBe(2);
        expect(info.dataStartByte).toBe(44);
        expect(info.dataEndByte).toBe(44 + pcm.length);
    });

    it("parses WAV files with extra odd-sized LIST/INFO metadata chunks", () => {
        const pcm = Buffer.alloc(16000 * 2 * 1); // 1 second
        const listPayload = Buffer.from("INFOISFTabc", "ascii"); // odd length (11 bytes)
        const wavPath = path.join(tmpDir, "with_list.wav");
        fs.writeFileSync(
            wavPath,
            buildPcmWav(16000, 1, 16, pcm, [{ id: "LIST", data: listPayload }])
        );

        const info = parseWavInfo(wavPath);
        // 12 (RIFF) + 24 (fmt) + 8 + 11 + 1 pad (LIST) + 8 (data header) = 64
        expect(info.dataStartByte).toBe(64);
        expect(info.dataEndByte).toBe(64 + pcm.length);
    });

    it("chunks WAV files with per-chunk (non-cumulative) durationSeconds and writes clean 44-byte headers", async () => {
        // 16kHz mono 16-bit = 32000 bytes/sec. 2.5 seconds = 80000 bytes.
        const pcm = Buffer.alloc(80000);
        for (let i = 0; i < pcm.length; i++) {
            pcm[i] = i % 256;
        }
        const wavPath = path.join(tmpDir, "source.wav");
        fs.writeFileSync(
            wavPath,
            buildPcmWav(16000, 1, 16, pcm, [{ id: "LIST", data: Buffer.from("meta", "ascii") }])
        );

        // Very small target size to force multiple chunks (~0.03125 MB ≈ 32768 bytes)
        const result = await chunkWavFile(wavPath, "ep-1", "pod-1", 32768 / (1024 * 1024));
        expect(result.totalChunks).toBe(3);

        const totalDuration = result.chunks.reduce(
            (sum, c) => sum + (c.durationSeconds ?? 0),
            0
        );
        expect(totalDuration).toBeCloseTo(2.5, 5);
        expect(result.chunks[0].durationSeconds).toBeCloseTo(1.024, 3);
        expect(result.chunks[1].durationSeconds).toBeCloseTo(1.024, 3);
        expect(result.chunks[2].durationSeconds).toBeCloseTo(0.452, 3);

        // Extract chunk 1 and verify it has a standard 44-byte header that nodejs-whisper accepts
        const outPath = path.join(tmpDir, "chunk_1.wav");
        await extractWavChunk(
            wavPath,
            outPath,
            result.chunks[1].startByte,
            result.chunks[1].endByte
        );

        const outBuf = fs.readFileSync(outPath);
        expect(outBuf.toString("ascii", 0, 4)).toBe("RIFF");
        expect(outBuf.toString("ascii", 8, 12)).toBe("WAVE");
        expect(outBuf.readUInt32LE(24)).toBe(16000);
        expect(outBuf.toString("ascii", 36, 40)).toBe("data");
        expect(outBuf.readUInt32LE(40)).toBe(
            result.chunks[1].endByte - result.chunks[1].startByte
        );
        expect(outBuf.length).toBe(44 + result.chunks[1].endByte - result.chunks[1].startByte);
    });

    it("normalizes whisper.cpp -oj JSON output using offsets", () => {
        const raw = {
            transcription: [
                {
                    timestamps: { from: "00:00:00,000", to: "00:00:02,500" },
                    offsets: { from: 0, to: 2500 },
                    text: " Hello world.",
                },
                {
                    timestamps: { from: "00:00:02,500", to: "00:00:05,000" },
                    offsets: { from: 2500, to: 5000 },
                    text: " Second line. ",
                },
            ],
        };

        const normalized = normalizeWhisperOutput(raw, 10);
        expect(normalized.text).toBe("Hello world. Second line.");
        expect(normalized.durationSeconds).toBe(10);
        expect(normalized.segments).toEqual([
            { id: 0, start: 0, end: 2.5, text: "Hello world." },
            { id: 1, start: 2.5, end: 5, text: "Second line." },
        ]);
    });

    it("preserves tinydiarize speaker_turn_next flags across normalization and chunk merging", () => {
        const chunk0 = {
            transcription: [
                {
                    offsets: { from: 0, to: 3000 },
                    text: " Host A speaking.",
                    speaker_turn_next: true,
                },
                {
                    offsets: { from: 3000, to: 6000 },
                    text: " Host B replies.",
                    speaker_turn_next: false,
                },
            ],
        };
        const chunk1 = {
            transcription: [
                {
                    offsets: { from: 0, to: 4000 },
                    text: " Still Host B.",
                    speaker_turn_next: true,
                },
            ],
        };

        const merged = mergeTranscriptions([chunk0, chunk1], [6, 4]);
        expect(merged.segments).toEqual([
            { id: 0, start: 0, end: 3, text: "Host A speaking.", speakerTurnNext: true },
            { id: 1, start: 3, end: 6, text: "Host B replies." },
            { id: 2, start: 6, end: 10, text: "Still Host B.", speakerTurnNext: true },
        ]);
    });

    it("normalizes whisper.cpp -oj JSON output falling back to timestamps", () => {
        const raw = {
            transcription: [
                {
                    timestamps: { from: "00:01:02,250", to: "00:01:05,500" },
                    text: " Timestamp fallback",
                },
            ],
        };

        const normalized = normalizeWhisperOutput(raw);
        expect(normalized.segments).toEqual([
            { id: 0, start: 62.25, end: 65.5, text: "Timestamp fallback" },
        ]);
    });

    it("merges transcriptions shifting timestamps by cumulative chunk duration in seconds", () => {
        const chunk0 = {
            transcription: [
                { offsets: { from: 0, to: 2000 }, text: "Intro" },
                { offsets: { from: 2000, to: 4000 }, text: "welcome" },
            ],
        };
        const chunk1 = {
            transcription: [
                { offsets: { from: 0, to: 3000 }, text: "Main topic" },
            ],
        };

        const merged = mergeTranscriptions([chunk0, chunk1], [10.5, 8.0]);
        expect(merged.text).toBe("Intro welcome Main topic");
        expect(merged.durationSeconds).toBe(18.5);
        expect(merged.segments).toEqual([
            { id: 0, start: 0, end: 2, text: "Intro" },
            { id: 1, start: 2, end: 4, text: "welcome" },
            { id: 2, start: 10.5, end: 13.5, text: "Main topic" },
        ]);
    });

    it("throws on unsupported JSON format", () => {
        expect(() => normalizeWhisperOutput({ unexpected: true })).toThrow(
            /Unsupported whisper JSON format/
        );
    });
});
