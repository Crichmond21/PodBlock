import { Readable } from "stream";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { mergeChunkTranscriptions } from "../transactionHandlers/podcastMergeTranscribe.handler";
import { extractEpisodeAds } from "../transactionHandlers/podcastExtractAds.handler";
import { removeEpisodeAds } from "../transactionHandlers/podcastRemoveAds.handler";
import {
    hasStageAlreadyCompleted,
    transactionStatus,
} from "../utils/transactionHandler";

function makeReadable(content: string | Buffer): Readable {
    return Readable.from([content]);
}

describe("hasStageAlreadyCompleted", () => {
    it("returns true when current status is at or past the target stage status", () => {
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Transcribing,
                transactionStatus.Transcribing
            )
        ).toBe(true);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Completed,
                transactionStatus.Transcribing
            )
        ).toBe(true);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.AdsExtracted,
                transactionStatus.Succeess
            )
        ).toBe(true);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Completed,
                transactionStatus.Completed
            )
        ).toBe(true);
    });

    it("returns false for earlier stages and non-progressed/terminal failure states", () => {
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Processing,
                transactionStatus.Transcribing
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.ExtractingAds,
                transactionStatus.AdsExtracted
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.RemovingAds,
                transactionStatus.Completed
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Error,
                transactionStatus.Transcribing
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.Cancelled,
                transactionStatus.Transcribing
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(
                transactionStatus.NotStarted,
                transactionStatus.Pending
            )
        ).toBe(false);
        expect(
            hasStageAlreadyCompleted(undefined, transactionStatus.Transcribing)
        ).toBe(false);
    });
});

describe("pipeline stage idempotency and non-premature retry error handling", () => {
    it("mergeChunkTranscriptions short-circuits duplicate deliveries once Succeess or later", async () => {
        const s3Send = jest.fn();
        const sqsSend = jest.fn();
        const updateFields = jest.fn();
        const read = jest.fn().mockResolvedValue({
            episode_guid: "ep-1",
            extraction_status: transactionStatus.ExtractingAds,
            transcription_s3_path: "pod-1/ep-1/transcription.json",
        });

        const result = await mergeChunkTranscriptions(
            {
                episodeId: "ep-1",
                podcastId: "pod-1",
                s3KeyPrefix: "pod-1/ep-1",
                chunks: [{ chunkIndex: 0, s3Key: "pod-1/ep-1/chunks/chunk_0.wav" }],
                totalChunks: 1,
            },
            {
                s3Client: { send: s3Send } as any,
                sqsClient: { send: sqsSend } as any,
                episodeDb: { read, updateFields },
                queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
            }
        );

        expect(result.finalTranscriptionKey).toBe("pod-1/ep-1/transcription.json");
        expect(s3Send).not.toHaveBeenCalled();
        expect(sqsSend).not.toHaveBeenCalled();
        expect(updateFields).not.toHaveBeenCalled();
    });

    it("mergeChunkTranscriptions records error_message without setting extraction_status=Error on transient failure", async () => {
        const s3Send = jest.fn().mockRejectedValue(new Error("S3 503 SlowDown"));
        const updateFields = jest.fn().mockResolvedValue(undefined);
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(
                mergeChunkTranscriptions(
                    {
                        episodeId: "ep-err",
                        podcastId: "pod-1",
                        s3KeyPrefix: "pod-1/ep-err",
                        chunks: [{ chunkIndex: 0, s3Key: "pod-1/ep-err/chunks/chunk_0.wav" }],
                        totalChunks: 1,
                    },
                    {
                        s3Client: { send: s3Send } as any,
                        sqsClient: { send: jest.fn() } as any,
                        episodeDb: {
                            read: jest.fn().mockResolvedValue({
                                episode_guid: "ep-err",
                                extraction_status: transactionStatus.Transcribing,
                            }),
                            updateFields,
                        },
                        queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
                    }
                )
            ).rejects.toThrow("S3 503 SlowDown");

            expect(updateFields).toHaveBeenCalledTimes(1);
            const [, updates] = updateFields.mock.calls[0];
            expect(updates.error_message).toBe("S3 503 SlowDown");
            expect(updates.extraction_status).toBeUndefined();
        } finally {
            errSpy.mockRestore();
        }
    });

    it("mergeChunkTranscriptions reverts status to Transcribing if ExtractAds SQS dispatch fails", async () => {
        const s3Send = jest.fn(async (cmd: any) => {
            if (cmd instanceof GetObjectCommand) {
                return {
                    Body: makeReadable(
                        JSON.stringify({
                            text: "Hello",
                            segments: [{ id: 0, start: 0, end: 1, text: "Hello" }],
                            durationSeconds: 1,
                        })
                    ),
                };
            }
            if (cmd instanceof PutObjectCommand) return {};
            throw new Error("unexpected");
        });
        const sqsSend = jest.fn().mockRejectedValue(new Error("SQS unavailable"));
        const updateFields = jest.fn().mockResolvedValue(undefined);
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(
                mergeChunkTranscriptions(
                    {
                        episodeId: "ep-sqs-fail",
                        podcastId: "pod-1",
                        s3KeyPrefix: "pod-1/ep-sqs-fail",
                        chunks: [{ chunkIndex: 0, s3Key: "pod-1/ep-sqs-fail/chunks/chunk_0.wav" }],
                        totalChunks: 1,
                    },
                    {
                        s3Client: { send: s3Send } as any,
                        sqsClient: { send: sqsSend } as any,
                        episodeDb: {
                            read: jest.fn().mockResolvedValue({
                                episode_guid: "ep-sqs-fail",
                                extraction_status: transactionStatus.Transcribing,
                            }),
                            updateFields,
                        },
                        queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
                    }
                )
            ).rejects.toThrow("SQS unavailable");

            expect(updateFields).toHaveBeenCalledTimes(2);
            expect(updateFields.mock.calls[1][1]).toMatchObject({
                extraction_status: transactionStatus.Transcribing,
                error_message: "SQS unavailable",
            });
        } finally {
            errSpy.mockRestore();
        }
    });

    it("extractEpisodeAds short-circuits duplicate deliveries once AdsExtracted or later", async () => {
        const s3Send = jest.fn();
        const sqsSend = jest.fn();
        const extractAdsFn = jest.fn();
        const updateFields = jest.fn();

        const result = await extractEpisodeAds(
            {
                episodeId: "ep-ads-done",
                podcastId: "pod-1",
                s3KeyPrefix: "pod-1/ep-ads-done",
            },
            {
                s3Client: { send: s3Send } as any,
                sqsClient: { send: sqsSend } as any,
                extractAdsFn,
                episodeDb: {
                    read: jest.fn().mockResolvedValue({
                        episode_guid: "ep-ads-done",
                        extraction_status: transactionStatus.Completed,
                        ad_intervals_s3_path: "pod-1/ep-ads-done/ad_intervals.json",
                        ad_intervals: [],
                        ad_extraction_model: "us.amazon.nova-pro-v1:0",
                    }),
                    updateFields,
                },
                queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
            }
        );

        expect(result.adIntervalsS3Key).toBe("pod-1/ep-ads-done/ad_intervals.json");
        expect(s3Send).not.toHaveBeenCalled();
        expect(sqsSend).not.toHaveBeenCalled();
        expect(extractAdsFn).not.toHaveBeenCalled();
        expect(updateFields).not.toHaveBeenCalled();
    });

    it("extractEpisodeAds records error_message without setting extraction_status=Error on transient Bedrock failure", async () => {
        const s3Send = jest.fn().mockResolvedValue({
            Body: makeReadable(
                JSON.stringify({
                    text: "Sample transcript",
                    segments: [{ id: 0, start: 0, end: 5, text: "Sample transcript" }],
                    durationSeconds: 5,
                })
            ),
        });
        const extractAdsFn = jest.fn().mockRejectedValue(new Error("ThrottlingException"));
        const updateFields = jest.fn().mockResolvedValue(undefined);
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(
                extractEpisodeAds(
                    {
                        episodeId: "ep-bedrock-err",
                        podcastId: "pod-1",
                        s3KeyPrefix: "pod-1/ep-bedrock-err",
                    },
                    {
                        s3Client: { send: s3Send } as any,
                        sqsClient: { send: jest.fn() } as any,
                        extractAdsFn,
                        episodeDb: {
                            read: jest.fn().mockResolvedValue({
                                episode_guid: "ep-bedrock-err",
                                extraction_status: transactionStatus.Succeess,
                            }),
                            updateFields,
                        },
                        queueUrl: "https://sqs.us-east-1.amazonaws.com/123/queue",
                    }
                )
            ).rejects.toThrow("ThrottlingException");

            // First call transitions to ExtractingAds, second records error_message only
            expect(updateFields).toHaveBeenCalledTimes(2);
            expect(updateFields.mock.calls[0][1]).toMatchObject({
                extraction_status: transactionStatus.ExtractingAds,
            });
            expect(updateFields.mock.calls[1][1].error_message).toBe("ThrottlingException");
            expect(updateFields.mock.calls[1][1].extraction_status).toBeUndefined();
        } finally {
            errSpy.mockRestore();
        }
    });

    it("removeEpisodeAds short-circuits duplicate deliveries once Completed", async () => {
        const s3Send = jest.fn();
        const stitchFn = jest.fn();
        const updateFields = jest.fn();

        const result = await removeEpisodeAds(
            {
                episodeId: "ep-clean-done",
                podcastId: "pod-1",
                s3KeyPrefix: "pod-1/ep-clean-done",
            },
            {
                s3Client: { send: s3Send } as any,
                stitchFn,
                episodeDb: {
                    read: jest.fn().mockResolvedValue({
                        episode_guid: "ep-clean-done",
                        extraction_status: transactionStatus.Completed,
                        clean_audio_s3_path: "pod-1/ep-clean-done/clean_audio.mp3",
                        clean_audio_duration_seconds: 1200,
                        ads_removed_seconds: 150,
                        kept_audio_segments: [{ start: 150, end: 1350 }],
                    }),
                    updateFields,
                },
            }
        );

        expect(result.cleanAudioS3Key).toBe("pod-1/ep-clean-done/clean_audio.mp3");
        expect(result.cleanDurationSeconds).toBe(1200);
        expect(result.adsRemovedSeconds).toBe(150);
        expect(s3Send).not.toHaveBeenCalled();
        expect(stitchFn).not.toHaveBeenCalled();
        expect(updateFields).not.toHaveBeenCalled();
    });

    it("removeEpisodeAds records error_message without setting extraction_status=Error on transient failure", async () => {
        const s3Send = jest.fn().mockRejectedValue(new Error("S3 download timeout"));
        const updateFields = jest.fn().mockResolvedValue(undefined);
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(
                removeEpisodeAds(
                    {
                        episodeId: "ep-rm-err",
                        podcastId: "pod-1",
                        s3KeyPrefix: "pod-1/ep-rm-err",
                    },
                    {
                        s3Client: { send: s3Send } as any,
                        episodeDb: {
                            read: jest.fn().mockResolvedValue({
                                episode_guid: "ep-rm-err",
                                extraction_status: transactionStatus.AdsExtracted,
                            }),
                            updateFields,
                        },
                    }
                )
            ).rejects.toThrow("S3 download timeout");

            expect(updateFields).toHaveBeenCalledTimes(2);
            expect(updateFields.mock.calls[0][1]).toMatchObject({
                extraction_status: transactionStatus.RemovingAds,
            });
            expect(updateFields.mock.calls[1][1].error_message).toBe("S3 download timeout");
            expect(updateFields.mock.calls[1][1].extraction_status).toBeUndefined();
        } finally {
            errSpy.mockRestore();
        }
    });
});
