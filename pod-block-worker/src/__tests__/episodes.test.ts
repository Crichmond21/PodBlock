import { processDlqEvent, parseDlqRecord } from "../entries/dlq";
import {
    createGetEpisodeAudioHandler,
    createProcessEpisodeHandler,
    isEpisodeInProgressStale,
    STALE_IN_PROGRESS_MS,
    toEpisodeDetail,
} from "../restHandlers/episodes.handler";
import { transactionStatus } from "../utils/transactionHandler";

describe("episodes detail & audio helpers", () => {
    const baseEpisode = {
        episode_guid: "ep-1",
        raw_guid: "raw-1",
        podcast_id: "pod-1",
        title: "Episode 1",
        description: "Full description text",
        date_published: "2026-12-22T10:00:00.000Z",
        mp3_rss_link: "https://cdn.example.com/ep1.mp3",
        extraction_status: transactionStatus.Completed,
        path_to_s3: "pod-1/ep-1",
        clean_audio_s3_path: "pod-1/ep-1/clean_audio.mp3",
        clean_audio_duration_seconds: 3000,
        ads_removed_seconds: 120,
        ad_extraction_model: "us.amazon.nova-lite-v1:0",
        ad_intervals: [
            {
                startSeconds: 60,
                endSeconds: 180,
                confidence: "high" as const,
                adType: "host_read" as const,
                sponsor: "Acme",
                reason: "Host read sponsor break",
            },
        ],
    };

    it("maps episode detail including ad_intervals, mp3_rss_link, and original availability", () => {
        const detail = toEpisodeDetail(baseEpisode);

        expect(detail.episode_id).toBe("ep-1");
        expect(detail.mp3_rss_link).toBe("https://cdn.example.com/ep1.mp3");
        expect(detail.original_audio_available).toBe(true);
        expect(detail.ad_count).toBe(1);
        expect(detail.ad_intervals).toHaveLength(1);
        expect(detail.ad_intervals?.[0].sponsor).toBe("Acme");
    });

    it("returns presigned S3 URL for original audio when present in S3", async () => {
        const handler = createGetEpisodeAudioHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(baseEpisode) },
            s3Client: { send: jest.fn().mockResolvedValue({}) },
            signUrl: jest
                .fn()
                .mockResolvedValue("https://s3.example.com/audio.mp3?sig=1") as any,
        });

        const res = await handler.handle({
            method: "GET",
            path: "/episodes/ep-1/audio",
            pathParams: { episodeId: "ep-1" },
            queryParams: { variant: "original" },
        });

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body!);
        expect(body.url).toBe("https://s3.example.com/audio.mp3?sig=1");
        expect(body.expires_in).toBe(14400);
        expect(body.variant).toBe("original");
    });

    it("falls back to mp3_rss_link for original audio when S3 object expired (NotFound)", async () => {
        const notFoundErr = Object.assign(new Error("NotFound"), {
            name: "NotFound",
            $metadata: { httpStatusCode: 404 },
        });
        const signUrl = jest.fn();
        const handler = createGetEpisodeAudioHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(baseEpisode) },
            s3Client: { send: jest.fn().mockRejectedValue(notFoundErr) },
            signUrl: signUrl as any,
        });

        const res = await handler.handle({
            method: "GET",
            path: "/episodes/ep-1/audio",
            pathParams: { episodeId: "ep-1" },
            queryParams: { variant: "original" },
        });

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body!);
        expect(body.url).toBe("https://cdn.example.com/ep1.mp3");
        expect(body.expires_in).toBe(0);
        expect(signUrl).not.toHaveBeenCalled();
    });
});

describe("ProcessEpisodeHandler stale retry & DLQ handler", () => {
    const oldQueueUrl = process.env.QUEUE_URL;
    beforeEach(() => {
        process.env.QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123/q";
    });
    afterEach(() => {
        process.env.QUEUE_URL = oldQueueUrl;
    });

    it("detects stale in-progress episodes cleanly", () => {
        const now = Date.parse("2026-12-23T12:00:00.000Z");
        expect(
            isEpisodeInProgressStale(
                {
                    extraction_status: transactionStatus.Transcribing,
                    updated_at: "2026-12-23T11:45:00.000Z",
                },
                now
            )
        ).toBe(false);
        expect(
            isEpisodeInProgressStale(
                {
                    extraction_status: transactionStatus.Transcribing,
                    updated_at: new Date(now - STALE_IN_PROGRESS_MS - 1000).toISOString(),
                },
                now
            )
        ).toBe(true);
        expect(
            isEpisodeInProgressStale(
                {
                    extraction_status: transactionStatus.Completed,
                    updated_at: "2026-12-20T00:00:00.000Z",
                },
                now
            )
        ).toBe(false);
    });

    it("re-queues stale in-progress episode while returning 202 for active ones", async () => {
        const now = Date.parse("2026-12-23T12:00:00.000Z");
        const staleRecord = {
            episode_guid: "0604c81e5cf60b75c1ec9550c8ef4f36",
            podcast_id: "pod-1",
            raw_guid: "raw-1",
            title: "Ep",
            description: "",
            date_published: "2026-12-23T10:00:00.000Z",
            mp3_rss_link: "https://cdn.example.com/ep1.mp3",
            extraction_status: transactionStatus.Transcribing,
            updated_at: "2026-12-23T10:00:00.000Z",
        };
        const write = jest.fn().mockResolvedValue(undefined);
        const sendSqs = jest.fn().mockResolvedValue(undefined);
        const handler = createProcessEpisodeHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(staleRecord), write },
            checkQuota: jest.fn().mockResolvedValue({ allowed: true, limit: 20 }),
            validateUrl: jest.fn().mockResolvedValue(new URL("https://cdn.example.com/ep1.mp3")),
            sendSqs,
            nowMs: () => now,
        });

        const res = await handler.handle({
            method: "POST",
            path: "/episodes/process",
            pathParams: {},
            auth: { user_id: "u1", email: "u1@example.com", role: "user", status: "approved" },
            body: {
                podcast_id: "pod-1",
                raw_guid: "raw-1",
                title: "Ep",
                description: "",
                date_published: "2026-12-23T10:00:00.000Z",
                mp3_rss_link: "https://cdn.example.com/ep1.mp3",
            },
        });

        expect(res.statusCode).toBe(202);
        expect(write).toHaveBeenCalledTimes(1);
        expect(sendSqs).toHaveBeenCalledTimes(1);
    });

    it("parses DLQ records and marks failed non-completed episodes as Error", async () => {
        const record: any = {
            messageId: "m-1",
            body: JSON.stringify({ episodeId: "ep-stuck", chunkIndex: 4 }),
            messageAttributes: {
                eventType: { stringValue: "Podcast:ChunkTranscription", dataType: "String" },
            },
        };
        expect(parseDlqRecord(record)).toEqual({
            episodeId: "ep-stuck",
            eventType: "Podcast:ChunkTranscription",
            chunkIndex: 4,
        });

        const updateFields = jest.fn().mockResolvedValue(undefined);
        const read = jest
            .fn()
            .mockResolvedValueOnce({
                episode_guid: "ep-stuck",
                extraction_status: transactionStatus.Transcribing,
                error_message: "whisper failed",
            })
            .mockResolvedValueOnce({
                episode_guid: "ep-done",
                extraction_status: transactionStatus.Completed,
            });

        const result = await processDlqEvent(
            {
                Records: [
                    record,
                    {
                        messageId: "m-2",
                        body: JSON.stringify({ episode_guid: "ep-done" }),
                        messageAttributes: {
                            eventType: { stringValue: "Podcast:Published", dataType: "String" },
                        },
                    } as any,
                ],
            },
            { read, updateFields },
            () => "2026-12-23T12:00:00.000Z"
        );

        expect(result).toEqual({
            markedErrorIds: ["ep-stuck"],
            skippedIds: ["ep-done"],
        });
        expect(updateFields).toHaveBeenCalledWith(
            { episode_guid: "ep-stuck" },
            {
                extraction_status: transactionStatus.Error,
                error_message:
                    "Failed in Podcast:ChunkTranscription (chunk 4): whisper failed",
                updated_at: "2026-12-23T12:00:00.000Z",
            }
        );
    });
});
