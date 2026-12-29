import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import {
    DeleteObjectsCommand,
    GetObjectCommand,
    PutObjectCommand,
} from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import {
    buildWhisperCliArgs,
    transcribeChunk,
} from "../transactionHandlers/podcastChunkTranscribe.handler";
import {
    cleanupIntermediateChunks,
    collectIntermediateChunkWavKeys,
    mergeChunkTranscriptions,
} from "../transactionHandlers/podcastMergeTranscribe.handler";
import { transactionStatus } from "../utils/transactionHandler";

function makeReadable(content: string | Buffer): Readable {
    return Readable.from([content]);
}

describe("podcastChunkTranscribe greedy decoding", () => {
    const oldBeam = process.env.WHISPER_BEAM_SIZE;
    const oldBestOf = process.env.WHISPER_BEST_OF;
    const oldMaxLen = process.env.WHISPER_MAX_LEN;

    afterEach(() => {
        if (oldBeam === undefined) delete process.env.WHISPER_BEAM_SIZE;
        else process.env.WHISPER_BEAM_SIZE = oldBeam;

        if (oldBestOf === undefined) delete process.env.WHISPER_BEST_OF;
        else process.env.WHISPER_BEST_OF = oldBestOf;

        if (oldMaxLen === undefined) delete process.env.WHISPER_MAX_LEN;
        else process.env.WHISPER_MAX_LEN = oldMaxLen;
    });

    it("defaults whisper-cli arguments to greedy decoding (-bs 1 -bo 1) with word-boundary segment wrapping (-ml 120 -sow)", () => {
        delete process.env.WHISPER_BEAM_SIZE;
        delete process.env.WHISPER_BEST_OF;
        delete process.env.WHISPER_MAX_LEN;

        expect(buildWhisperCliArgs("/models/base.en.bin", "/tmp/c0.wav")).toEqual([
            "-mc",
            "0",
            "-sns",
            "-bs",
            "1",
            "-bo",
            "1",
            "-ml",
            "120",
            "-sow",
            "-l",
            "en",
            "-oj",
            "-m",
            "/models/base.en.bin",
            "-f",
            "/tmp/c0.wav",
        ]);
    });

    it("respects WHISPER_BEAM_SIZE and WHISPER_BEST_OF env overrides and ignores invalid values", () => {
        process.env.WHISPER_BEAM_SIZE = "5";
        process.env.WHISPER_BEST_OF = "3";
        expect(buildWhisperCliArgs("/m.bin", "/f.wav")).toEqual(
            expect.arrayContaining(["-bs", "5", "-bo", "3"])
        );

        process.env.WHISPER_BEAM_SIZE = "0";
        process.env.WHISPER_BEST_OF = "abc";
        const args = buildWhisperCliArgs("/m.bin", "/f.wav");
        expect(args.slice(args.indexOf("-bs"), args.indexOf("-bs") + 4)).toEqual([
            "-bs",
            "1",
            "-bo",
            "1",
        ]);
    });

    it("respects WHISPER_MAX_LEN env overrides, disables wrapping on 0, and ignores invalid values", () => {
        process.env.WHISPER_MAX_LEN = "200";
        expect(buildWhisperCliArgs("/m.bin", "/f.wav")).toEqual(
            expect.arrayContaining(["-ml", "200", "-sow"])
        );

        process.env.WHISPER_MAX_LEN = "0";
        const disabledArgs = buildWhisperCliArgs("/m.bin", "/f.wav");
        expect(disabledArgs).not.toContain("-ml");
        expect(disabledArgs).not.toContain("-sow");

        process.env.WHISPER_MAX_LEN = "-5";
        expect(buildWhisperCliArgs("/m.bin", "/f.wav")).toEqual(
            expect.arrayContaining(["-ml", "120", "-sow"])
        );
    });

    it("auto-enables -tdrz for tinydiarize models and respects WHISPER_TINYDIARIZE=false", () => {
        const oldTdrz = process.env.WHISPER_TINYDIARIZE;
        try {
            delete process.env.WHISPER_TINYDIARIZE;
            expect(
                buildWhisperCliArgs("/models/ggml-small.en-tdrz.bin", "/tmp/c0.wav")
            ).toContain("-tdrz");
            expect(
                buildWhisperCliArgs("/models/ggml-base.en.bin", "/tmp/c0.wav")
            ).not.toContain("-tdrz");

            process.env.WHISPER_TINYDIARIZE = "false";
            expect(
                buildWhisperCliArgs("/models/ggml-small.en-tdrz.bin", "/tmp/c0.wav")
            ).not.toContain("-tdrz");
        } finally {
            if (oldTdrz === undefined) delete process.env.WHISPER_TINYDIARIZE;
            else process.env.WHISPER_TINYDIARIZE = oldTdrz;
        }
    });

    it("runs whisper-cli with greedy flags, uploads normalized chunk JSON, and dispatches merge on final chunk", async () => {
        delete process.env.WHISPER_BEAM_SIZE;
        delete process.env.WHISPER_BEST_OF;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "podblock-chunk-test-"));
        try {
            const s3Send = jest.fn(async (cmd: any) => {
                if (cmd instanceof GetObjectCommand) {
                    return { Body: makeReadable(Buffer.from("RIFFfakewav")) };
                }
                if (cmd instanceof PutObjectCommand) {
                    return {};
                }
                throw new Error(`Unexpected S3 command: ${cmd?.constructor?.name}`);
            });
            const sqsSend = jest.fn().mockResolvedValue({});
            const recordCompletedChunk = jest.fn().mockResolvedValue({
                added: true,
                completedCount: 2,
                item: {
                    path_to_s3: "pod-1/ep-1",
                    chunks_metadata: [
                        { chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav", durationSeconds: 10 },
                        { chunkIndex: 1, s3Key: "pod-1/ep-1/chunks/chunk_1.wav", durationSeconds: 8 },
                    ],
                },
            });
            const runWhisperCli = jest.fn(async (_binPath: string, args: string[]) => {
                const wavPath = args[args.indexOf("-f") + 1];
                fs.writeFileSync(
                    `${wavPath}.json`,
                    JSON.stringify({
                        transcription: [
                            { offsets: { from: 0, to: 2000 }, text: " Hello world." },
                        ],
                    })
                );
            });

            const result = await transcribeChunk(
                {
                    episodeId: "ep-1",
                    podcastId: "pod-1",
                    chunkIndex: 1,
                    s3Key: "pod-1/ep-1/chunks/chunk_1.wav",
                    totalChunks: 2,
                    durationSeconds: 8,
                },
                {
                    s3Client: { send: s3Send } as any,
                    sqsClient: { send: sqsSend } as any,
                    episodeDb: { recordCompletedChunk, updateFields: jest.fn() },
                    resolveWhisper: () => ({
                        binPath: "/usr/local/bin/whisper-cli",
                        modelPath: "/models/ggml-base.en.bin",
                    }),
                    runWhisperCli,
                    tmpDir,
                    queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
                }
            );

            expect(runWhisperCli).toHaveBeenCalledWith(
                "/usr/local/bin/whisper-cli",
                [
                    "-mc",
                    "0",
                    "-sns",
                    "-bs",
                    "1",
                    "-bo",
                    "1",
                    "-ml",
                    "120",
                    "-sow",
                    "-l",
                    "en",
                    "-oj",
                    "-m",
                    "/models/ggml-base.en.bin",
                    "-f",
                    path.join(tmpDir, "ep-1_chunk_1.wav"),
                ]
            );
            expect(result.transcriptionJson).toEqual({
                text: "Hello world.",
                segments: [{ id: 0, start: 0, end: 2, text: "Hello world." }],
                durationSeconds: 8,
            });

            const putCmd = s3Send.mock.calls[1][0] as PutObjectCommand;
            expect(putCmd.input).toMatchObject({
                Key: "pod-1/ep-1/transcriptions/chunk_1.json",
                Tagging: "lifecycle=chunk",
            });

            expect(sqsSend).toHaveBeenCalledTimes(1);
            const mergeCmd = sqsSend.mock.calls[0][0] as SendMessageCommand;
            expect(mergeCmd.input.MessageAttributes?.eventType?.StringValue).toBe(
                "Podcast:MergeTranscription"
            );
            expect(JSON.parse(mergeCmd.input.MessageBody!)).toEqual({
                episodeId: "ep-1",
                podcastId: "pod-1",
                s3KeyPrefix: "pod-1/ep-1",
                chunks: [
                    { chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav", durationSeconds: 10 },
                    { chunkIndex: 1, s3Key: "pod-1/ep-1/chunks/chunk_1.wav", durationSeconds: 8 },
                ],
                totalChunks: 2,
            });

            // Temp files cleaned up
            expect(fs.readdirSync(tmpDir)).toEqual([]);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe("podcastMergeTranscribe intermediate chunk cleanup", () => {
    it("collects deduplicated chunk WAV keys and falls back when chunks list is empty", () => {
        expect(
            collectIntermediateChunkWavKeys(
                "pod-1/ep-1",
                [
                    { chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav" },
                    { chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav" },
                    { chunkIndex: 1, s3Key: "pod-1/ep-1/chunks/chunk_1.wav" },
                ],
                2
            )
        ).toEqual([
            "pod-1/ep-1/chunks/chunk_0.wav",
            "pod-1/ep-1/chunks/chunk_1.wav",
        ]);

        expect(collectIntermediateChunkWavKeys("pod-1/ep-1", [], 3)).toEqual([
            "pod-1/ep-1/chunks/chunk_0.wav",
            "pod-1/ep-1/chunks/chunk_1.wav",
            "pod-1/ep-1/chunks/chunk_2.wav",
        ]);
    });

    it("batches S3 DeleteObjects calls at 1000 keys and accounts for partial errors", async () => {
        const keys = Array.from({ length: 1005 }, (_, i) => `p/e/chunks/chunk_${i}.wav`);
        const s3Send = jest
            .fn()
            .mockResolvedValueOnce({ Errors: [{ Key: "p/e/chunks/chunk_0.wav", Code: "AccessDenied" }] })
            .mockResolvedValueOnce({});

        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const deleted = await cleanupIntermediateChunks(
                { send: s3Send } as any,
                "pod-block-transcription-assets",
                keys,
                "ep-batch"
            );
            expect(s3Send).toHaveBeenCalledTimes(2);
            expect((s3Send.mock.calls[0][0] as DeleteObjectsCommand).input.Delete?.Objects).toHaveLength(1000);
            expect((s3Send.mock.calls[1][0] as DeleteObjectsCommand).input.Delete?.Objects).toHaveLength(5);
            expect(deleted).toBe(1004);
            expect(warnSpy).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("merges chunk transcriptions, dispatches ExtractAds, and deletes intermediate WAV chunks", async () => {
        const s3Send = jest.fn(async (cmd: any) => {
            if (cmd instanceof GetObjectCommand) {
                const key = cmd.input.Key!;
                const idx = key.includes("chunk_0") ? 0 : 1;
                return {
                    Body: makeReadable(
                        JSON.stringify({
                            text: idx === 0 ? "Part one" : "Part two",
                            segments: [{ id: 0, start: 0, end: 2, text: idx === 0 ? "Part one" : "Part two" }],
                            durationSeconds: 10,
                        })
                    ),
                };
            }
            if (cmd instanceof PutObjectCommand || cmd instanceof DeleteObjectsCommand) {
                return {};
            }
            throw new Error(`Unexpected S3 command: ${cmd?.constructor?.name}`);
        });
        const sqsSend = jest.fn().mockResolvedValue({});
        const updateFields = jest.fn().mockResolvedValue(undefined);

        const result = await mergeChunkTranscriptions(
            {
                episodeId: "ep-1",
                podcastId: "pod-1",
                s3KeyPrefix: "pod-1/ep-1",
                chunks: [
                    { chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav", durationSeconds: 10 },
                    { chunkIndex: 1, s3Key: "pod-1/ep-1/chunks/chunk_1.wav", durationSeconds: 8 },
                ],
                totalChunks: 2,
            },
            {
                s3Client: { send: s3Send } as any,
                sqsClient: { send: sqsSend } as any,
                episodeDb: { updateFields },
                queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
            }
        );

        expect(result.finalTranscriptionKey).toBe("pod-1/ep-1/transcription.json");
        expect(result.deletedChunksCount).toBe(2);

        expect(updateFields).toHaveBeenCalledWith(
            { episode_guid: "ep-1" },
            expect.objectContaining({
                extraction_status: transactionStatus.Succeess,
                transcription_s3_path: "pod-1/ep-1/transcription.json",
            }),
            ["error_message"]
        );

        expect(sqsSend).toHaveBeenCalledTimes(1);
        const extractCmd = sqsSend.mock.calls[0][0] as SendMessageCommand;
        expect(extractCmd.input.MessageAttributes?.eventType?.StringValue).toBe(
            "Podcast:ExtractAds"
        );

        const deleteCalls = s3Send.mock.calls
            .map((c) => c[0])
            .filter((cmd) => cmd instanceof DeleteObjectsCommand) as DeleteObjectsCommand[];
        expect(deleteCalls).toHaveLength(1);
        expect(deleteCalls[0].input).toEqual({
            Bucket: "pod-block-transcription-assets",
            Delete: {
                Objects: [
                    { Key: "pod-1/ep-1/chunks/chunk_0.wav" },
                    { Key: "pod-1/ep-1/chunks/chunk_1.wav" },
                ],
                Quiet: true,
            },
        });
    });

    it("does not fail merge if intermediate chunk cleanup throws", async () => {
        const s3Send = jest.fn(async (cmd: any) => {
            if (cmd instanceof GetObjectCommand) {
                return {
                    Body: makeReadable(
                        JSON.stringify({
                            text: "Only chunk",
                            segments: [{ id: 0, start: 0, end: 2, text: "Only chunk" }],
                            durationSeconds: 5,
                        })
                    ),
                };
            }
            if (cmd instanceof PutObjectCommand) {
                return {};
            }
            if (cmd instanceof DeleteObjectsCommand) {
                throw new Error("S3 transient failure");
            }
            throw new Error(`Unexpected S3 command`);
        });
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

        try {
            const result = await mergeChunkTranscriptions(
                {
                    episodeId: "ep-2",
                    podcastId: "pod-1",
                    s3KeyPrefix: "pod-1/ep-2",
                    chunks: [{ chunkIndex: 0, s3Key: "pod-1/ep-2/chunks/chunk_0.wav", durationSeconds: 5 }],
                    totalChunks: 1,
                },
                {
                    s3Client: { send: s3Send } as any,
                    sqsClient: { send: jest.fn().mockResolvedValue({}) } as any,
                    episodeDb: { updateFields: jest.fn().mockResolvedValue(undefined) },
                    queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
                }
            );

            expect(result.finalTranscriptionKey).toBe("pod-1/ep-2/transcription.json");
            expect(result.deletedChunksCount).toBe(0);
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });
});

describe("consumer arm64 & S3 cleanup configuration", () => {
    const workerRoot = path.resolve(__dirname, "../..");
    const repoRoot = path.resolve(workerRoot, "..");

    it("configures consumer Lambda for arm64, greedy decoding, and s3:DeleteObject", () => {
        const sls = fs.readFileSync(path.join(workerRoot, "serverless.yml"), "utf-8");
        expect(sls).toMatch(/consumer:[\s\S]*?architecture:\s*arm64/);
        expect(sls).toContain("WHISPER_MAX_LEN: ${env:WHISPER_MAX_LEN, '120'}");
        expect(sls).toContain("WHISPER_BEAM_SIZE: ${env:WHISPER_BEAM_SIZE, '1'}");
        expect(sls).toContain("WHISPER_BEST_OF: ${env:WHISPER_BEST_OF, '1'}");
        expect(sls).toMatch(/ConsumerServiceRole:[\s\S]*?-\s*s3:DeleteObject/);
    });

    it("supports arm64 builds in Dockerfile.consumer, build scripts, and GitHub Actions workflow", () => {
        const dockerfile = fs.readFileSync(path.join(workerRoot, "Dockerfile.consumer"), "utf-8");
        expect(dockerfile).toContain("ARG TARGETARCH");
        expect(dockerfile).toContain("-DGGML_CPU_ARM_ARCH=armv8.2-a+fp16+dotprod");

        const buildAll = fs.readFileSync(path.join(workerRoot, "build-all.sh"), "utf-8");
        expect(buildAll).toContain('"Dockerfile.consumer" "pod-block-consumer" "${IMAGE_TAG}" "linux/arm64"');

        const buildAndPush = fs.readFileSync(path.join(workerRoot, "build-and-push.sh"), "utf-8");
        expect(buildAndPush).toContain('--platform "${PLATFORM}"');

        const workflow = fs.readFileSync(
            path.join(repoRoot, ".github", "workflows", "build-and-push.yml"),
            "utf-8"
        );
        expect(workflow).toContain("docker/setup-qemu-action@v3");
    });
});
