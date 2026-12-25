import { processDlqEvent, parseDlqRecord } from "../entries/dlq";
import {
    createInviteUserAdminHandler,
    createListFlagsAdminHandler,
    createResolveFlagAdminHandler,
} from "../restHandlers/admin.handler";
import {
    createFlagEpisodeAdHandler,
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
        kept_audio_segments: [
            { startSeconds: 0, endSeconds: 60 },
            { startSeconds: 180, endSeconds: 3120 },
        ],
    };

    it("maps episode detail including ad_intervals, kept_audio_segments, mp3_rss_link, and original availability", () => {
        const detail = toEpisodeDetail(baseEpisode);

        expect(detail.episode_id).toBe("ep-1");
        expect(detail.mp3_rss_link).toBe("https://cdn.example.com/ep1.mp3");
        expect(detail.original_audio_available).toBe(true);
        expect(detail.ad_count).toBe(1);
        expect(detail.ad_intervals).toHaveLength(1);
        expect(detail.ad_intervals?.[0].sponsor).toBe("Acme");
        expect(detail.kept_audio_segments).toEqual([
            { startSeconds: 0, endSeconds: 60 },
            { startSeconds: 180, endSeconds: 3120 },
        ]);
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
        expect(body.kept_audio_segments).toEqual(baseEpisode.kept_audio_segments);
        expect(body.ad_intervals).toBeUndefined();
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
        expect(body.kept_audio_segments).toEqual(baseEpisode.kept_audio_segments);
        expect(signUrl).not.toHaveBeenCalled();
    });

    it("returns kept_audio_segments for clean audio and falls back to ad_intervals when kept_audio_segments is absent", async () => {
        const cleanHandler = createGetEpisodeAudioHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(baseEpisode) },
            signUrl: jest
                .fn()
                .mockResolvedValue("https://s3.example.com/clean.mp3?sig=1") as any,
        });

        const cleanRes = await cleanHandler.handle({
            method: "GET",
            path: "/episodes/ep-1/audio",
            pathParams: { episodeId: "ep-1" },
            queryParams: { variant: "clean" },
        });
        expect(cleanRes.statusCode).toBe(200);
        const cleanBody = JSON.parse(cleanRes.body!);
        expect(cleanBody.kept_audio_segments).toEqual(baseEpisode.kept_audio_segments);
        expect(cleanBody.ad_intervals).toBeUndefined();

        const { kept_audio_segments: _omitted, ...legacyEpisode } = baseEpisode;
        const legacyHandler = createGetEpisodeAudioHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(legacyEpisode) },
            signUrl: jest
                .fn()
                .mockResolvedValue("https://s3.example.com/clean.mp3?sig=2") as any,
        });
        const legacyRes = await legacyHandler.handle({
            method: "GET",
            path: "/episodes/ep-1/audio",
            pathParams: { episodeId: "ep-1" },
            queryParams: { variant: "clean" },
        });
        expect(legacyRes.statusCode).toBe(200);
        const legacyBody = JSON.parse(legacyRes.body!);
        expect(legacyBody.kept_audio_segments).toBeNull();
        expect(legacyBody.ad_intervals).toEqual(baseEpisode.ad_intervals);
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
        const recordUsage = jest.fn().mockResolvedValue(undefined);
        const handler = createProcessEpisodeHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(staleRecord), write },
            checkQuota: jest.fn().mockResolvedValue({ allowed: true, limit: 20 }),
            validateUrl: jest.fn().mockResolvedValue(new URL("https://cdn.example.com/ep1.mp3")),
            sendSqs,
            recordUsage,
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
        expect(recordUsage).toHaveBeenCalledWith("u1");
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

describe("Episode ad flagging & role visibility", () => {
    it("hides ad_extraction_model and other users flags from non-admin viewers", () => {
        const ep = {
            episode_guid: "ep-1",
            raw_guid: "raw-1",
            podcast_id: "pod-1",
            title: "Ep",
            description: "",
            date_published: "2026-12-23T10:00:00.000Z",
            mp3_rss_link: "https://cdn.example.com/ep1.mp3",
            extraction_status: transactionStatus.Completed,
            ad_extraction_model: "us.amazon.nova-lite-v1:0",
            ad_flags: [
                {
                    flag_id: "f1",
                    user_id: "u-1",
                    issue_type: "bad_boundaries" as const,
                    note: "cut short",
                    created_at: "2026-12-23T11:00:00.000Z",
                },
                {
                    flag_id: "f2",
                    user_id: "u-2",
                    issue_type: "missed_ad" as const,
                    note: "missed read",
                    created_at: "2026-12-23T11:05:00.000Z",
                },
            ],
        };

        const userDetail = toEpisodeDetail(ep, null, {
            includeAdminFields: false,
            viewerUserId: "u-1",
        });
        expect(userDetail.ad_extraction_model).toBeNull();
        expect(userDetail.ad_flags.map((f) => f.flag_id)).toEqual(["f1"]);

        const adminDetail = toEpisodeDetail(ep, null, {
            includeAdminFields: true,
            viewerUserId: "admin-1",
        });
        expect(adminDetail.ad_extraction_model).toBe("us.amazon.nova-lite-v1:0");
        expect(adminDetail.ad_flags).toHaveLength(2);
    });

    it("flags an interval and allows admins to list & resolve flags", async () => {
        const episode = {
            episode_guid: "ep-1",
            raw_guid: "raw-1",
            podcast_id: "pod-1",
            podcast_title: "Show",
            title: "Ep 1",
            description: "",
            date_published: "2026-12-23T10:00:00.000Z",
            mp3_rss_link: "https://cdn.example.com/ep1.mp3",
            extraction_status: transactionStatus.Completed,
            ad_intervals: [
                {
                    startSeconds: 100,
                    endSeconds: 200,
                    confidence: "high" as const,
                    adType: "host_read" as const,
                    sponsor: "Acme",
                    reason: "Host read",
                },
            ],
            ad_flags: [] as any[],
        };

        const updateFields = jest.fn().mockImplementation(async (_k, updates, removeAttrs) => {
            if (removeAttrs?.includes("ad_flags")) {
                episode.ad_flags = [];
            } else if (updates.ad_flags) {
                episode.ad_flags = updates.ad_flags;
            }
        });

        const flagHandler = createFlagEpisodeAdHandler({
            episodeDb: { read: jest.fn().mockResolvedValue(episode), updateFields },
            nowIso: () => "2026-12-23T12:00:00.000Z",
            newFlagId: () => "flag-abc",
        });

        const flagRes = await flagHandler.handle({
            method: "POST",
            path: "/episodes/ep-1/flags",
            pathParams: { episodeId: "ep-1" },
            auth: { user_id: "u-1", email: "u1@example.com", role: "user", status: "approved" },
            body: {
                interval_index: 0,
                issue_type: "bad_boundaries",
                note: "Starts 15s early",
            },
        });
        expect(flagRes.statusCode).toBe(201);
        expect(JSON.parse(flagRes.body!).flag).toMatchObject({
            flag_id: "flag-abc",
            sponsor: "Acme",
            start_seconds: 100,
            end_seconds: 200,
        });

        const listHandler = createListFlagsAdminHandler({
            scanAll: jest.fn().mockResolvedValue([episode]),
        });
        const listRes = await listHandler.handle({
            method: "GET",
            path: "/admin/flags",
            pathParams: {},
        });
        expect(listRes.statusCode).toBe(200);
        expect(JSON.parse(listRes.body!).items).toHaveLength(1);

        const resolveHandler = createResolveFlagAdminHandler({
            read: jest.fn().mockResolvedValue(episode),
            updateFields,
        });
        const resolveRes = await resolveHandler.handle({
            method: "DELETE",
            path: "/admin/episodes/ep-1/flags/flag-abc",
            pathParams: { episodeId: "ep-1", flagId: "flag-abc" },
        });
        expect(resolveRes.statusCode).toBe(200);
        expect(JSON.parse(resolveRes.body!).remaining_flags).toEqual([]);
        expect(episode.ad_flags).toEqual([]);
    });

    it("invites a user, sends an SES invite email, and tolerates SES sandbox rejection", async () => {
        const cognito = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    User: {
                        Username: "u-sub-1",
                        Attributes: [{ Name: "sub", Value: "u-sub-1" }],
                    },
                })
                .mockResolvedValueOnce({}),
        };
        const ses = { send: jest.fn().mockResolvedValue({}) };
        const usersDb = {
            read: jest.fn().mockResolvedValue(null),
            write: jest.fn().mockResolvedValue(undefined),
        };

        const handler = createInviteUserAdminHandler({
            cognito: cognito as any,
            ses: ses as any,
            usersDb: usersDb as any,
            userPoolId: "us-east-1_pool",
            fromEmail: "PodBlock <noreply@podblock.carterrichmond.com>",
            appUrl: "https://podblock.carterrichmond.com",
        });

        const res = await handler.handle({
            method: "POST",
            path: "/admin/users",
            pathParams: {},
            auth: {
                user_id: "admin-1",
                email: "admin@example.com",
                role: "admin",
                status: "approved",
            },
            body: { email: "Friend@Example.com", role: "user" },
        });

        expect(res.statusCode).toBe(201);
        const body = JSON.parse(res.body!);
        expect(body.user.email).toBe("friend@example.com");
        expect(body.invite_email_sent).toBe(true);
        expect(ses.send).toHaveBeenCalledTimes(1);

        // Sandbox / delivery error should still return 201 with invite_email_sent=false
        const failingSes = {
            send: jest
                .fn()
                .mockRejectedValue(new Error("Email address is not verified.")),
        };
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const cognito2 = {
                send: jest
                    .fn()
                    .mockResolvedValueOnce({
                        User: { Attributes: [{ Name: "sub", Value: "u-sub-2" }] },
                    })
                    .mockResolvedValueOnce({}),
            };
            const handler2 = createInviteUserAdminHandler({
                cognito: cognito2 as any,
                ses: failingSes as any,
                usersDb: usersDb as any,
                userPoolId: "us-east-1_pool",
                fromEmail: "PodBlock <noreply@podblock.carterrichmond.com>",
                appUrl: "https://podblock.carterrichmond.com",
            });
            const res2 = await handler2.handle({
                method: "POST",
                path: "/admin/users",
                pathParams: {},
                auth: {
                    user_id: "admin-1",
                    email: "admin@example.com",
                    role: "admin",
                    status: "approved",
                },
                body: { email: "unverified@example.com", role: "user" },
            });
            expect(res2.statusCode).toBe(201);
            const body2 = JSON.parse(res2.body!);
            expect(body2.invite_email_sent).toBe(false);
            expect(body2.invite_email_error).toContain("not verified");
        } finally {
            warnSpy.mockRestore();
        }
    });
});
