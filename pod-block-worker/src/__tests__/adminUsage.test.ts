import {
    createGetUsageAdminHandler,
    createInviteUserAdminHandler,
} from "../restHandlers/admin.handler";
import { createGetEpisodeAudioHandler } from "../restHandlers/episodes.handler";
import { RestHandler } from "../utils/restHandler";
import { transactionStatus } from "../utils/transactionHandler";
import {
    getDailyQuotaCountsForUsers,
    incrementUserUsageCounter,
} from "../utils/userUsage";

describe("userUsage helpers", () => {
    it("atomically increments process and play counters and ignores conditional miss", async () => {
        const send = jest
            .fn()
            .mockResolvedValueOnce({})
            .mockRejectedValueOnce(
                Object.assign(new Error("Missing"), {
                    name: "ConditionalCheckFailedException",
                })
            );

        await incrementUserUsageCounter("u1", "process", {
            now: new Date("2026-12-24T10:00:00.000Z"),
            tableName: "PodBlock-Users",
            client: { send },
        });
        expect(send).toHaveBeenCalledTimes(1);
        const cmdInput = send.mock.calls[0][0].input;
        expect(cmdInput.ExpressionAttributeNames["#cnt"]).toBe(
            "episodes_processed_count"
        );
        expect(cmdInput.ExpressionAttributeNames["#ts"]).toBe(
            "last_processed_at"
        );

        await expect(
            incrementUserUsageCounter("u-missing", "play", {
                now: new Date("2026-12-24T10:00:00.000Z"),
                tableName: "PodBlock-Users",
                client: { send },
            })
        ).resolves.toBeUndefined();
    });

    it("reads daily quota counts with BatchGetItem and handles unprocessed keys", async () => {
        const send = jest
            .fn()
            .mockResolvedValueOnce({
                Responses: {
                    "PodBlock-RateLimits": [
                        {
                            limit_key: { S: "u1#2026-12-24" },
                            request_count: { N: "4" },
                        },
                    ],
                },
                UnprocessedKeys: {
                    "PodBlock-RateLimits": {
                        Keys: [{ limit_key: { S: "u2#2026-12-24" } }],
                    },
                },
            })
            .mockResolvedValueOnce({
                Responses: {
                    "PodBlock-RateLimits": [
                        {
                            limit_key: { S: "u2#2026-12-24" },
                            request_count: { N: "12" },
                        },
                    ],
                },
            });

        const counts = await getDailyQuotaCountsForUsers(["u1", "u2"], {
            now: new Date("2026-12-24T15:00:00.000Z"),
            tableName: "PodBlock-RateLimits",
            client: { send },
        });

        expect(counts.get("u1")).toBe(4);
        expect(counts.get("u2")).toBe(12);
        expect(send).toHaveBeenCalledTimes(2);
    });
});

describe("GetUsageAdminHandler", () => {
    it("aggregates summary and per-user usage metrics accurately", async () => {
        const now = new Date("2026-12-24T15:00:00.000Z");

        const handler = createGetUsageAdminHandler({
            usersDb: {
                scanAll: jest.fn().mockResolvedValue([
                    {
                        user_id: "u-admin",
                        email: "admin@example.com",
                        role: "admin",
                        status: "approved",
                        created_at: "2026-12-01T00:00:00.000Z",
                        updated_at: "2026-12-01T00:00:00.000Z",
                        last_active_at: "2026-12-24T14:30:00.000Z",
                        episodes_processed_count: 5,
                        last_processed_at: "2026-12-24T12:00:00.000Z",
                        audio_plays_count: 9,
                        last_played_at: "2026-12-24T14:30:00.000Z",
                    },
                    {
                        user_id: "u-friend",
                        email: "friend@example.com",
                        role: "user",
                        status: "approved",
                        created_at: "2026-12-10T00:00:00.000Z",
                        updated_at: "2026-12-10T00:00:00.000Z",
                        last_active_at: "2026-12-20T09:00:00.000Z",
                        audio_plays_count: 2,
                    },
                    {
                        user_id: "u-revoked",
                        email: "revoked@example.com",
                        role: "user",
                        status: "revoked",
                        created_at: "2026-12-05T00:00:00.000Z",
                        updated_at: "2026-12-12T00:00:00.000Z",
                    },
                ]),
            },
            userPodcastsDb: {
                scanAll: jest.fn().mockResolvedValue([
                    {
                        user_id: "u-admin",
                        podcast_id: "p1",
                        title: "Show 1",
                        image_url: "https://example.com/1.png",
                        rss_url: "https://example.com/1.xml",
                        source: "rss",
                        saved_at: "2026-12-01T00:00:00.000Z",
                    },
                    {
                        user_id: "u-admin",
                        podcast_id: "p2",
                        title: "Show 2",
                        image_url: "https://example.com/2.png",
                        rss_url: "https://example.com/2.xml",
                        source: "rss",
                        saved_at: "2026-12-02T00:00:00.000Z",
                    },
                    {
                        user_id: "u-friend",
                        podcast_id: "p1",
                        title: "Show 1",
                        image_url: "https://example.com/1.png",
                        rss_url: "https://example.com/1.xml",
                        source: "rss",
                        saved_at: "2026-12-11T00:00:00.000Z",
                    },
                ]),
            },
            episodeDb: {
                scanAll: jest.fn().mockResolvedValue([
                    {
                        episode_guid: "e1",
                        podcast_id: "p1",
                        title: "Ep 1",
                        description: "",
                        date_published: "2026-12-20T00:00:00.000Z",
                        mp3_rss_link: "https://example.com/e1.mp3",
                        extraction_status: transactionStatus.Completed,
                        requested_by_user_id: "u-admin",
                        clean_audio_duration_seconds: 1800,
                        ads_removed_seconds: 120,
                        ad_removal_completed_at: "2026-12-24T10:00:00.000Z",
                        updated_at: "2026-12-24T10:00:00.000Z",
                        ad_extraction_usage: {
                            inputTokens: 1000,
                            outputTokens: 200,
                        },
                        ad_flags: [
                            {
                                flag_id: "f1",
                                user_id: "u-friend",
                                issue_type: "missed_ad",
                                note: "",
                                created_at: "2026-12-21T00:00:00.000Z",
                            },
                        ],
                    },
                    {
                        episode_guid: "e2",
                        podcast_id: "p1",
                        title: "Ep 2",
                        description: "",
                        date_published: "2026-12-24T00:00:00.000Z",
                        mp3_rss_link: "https://example.com/e2.mp3",
                        extraction_status: transactionStatus.Transcribing,
                        requested_by_user_id: "u-friend",
                        updated_at: "2026-12-24T14:50:00.000Z",
                    },
                    {
                        episode_guid: "e3",
                        podcast_id: "p2",
                        title: "Ep 3",
                        description: "",
                        date_published: "2026-12-23T00:00:00.000Z",
                        mp3_rss_link: "https://example.com/e3.mp3",
                        extraction_status: transactionStatus.Error,
                        updated_at: "2026-12-23T00:00:00.000Z",
                    },
                ]),
            },
            getDailyQuotaCounts: jest
                .fn()
                .mockResolvedValue(new Map([["u-admin", 3], ["u-friend", 1]])),
            dailyLimit: 20,
            now: () => now,
        });

        const rest = new RestHandler();
        rest.register(handler);

        // Non-admin rejected
        const forbidden = await rest.handle(
            { method: "GET", path: "/admin/usage" },
            undefined,
            undefined,
            async () => ({
                auth: {
                    user_id: "u-friend",
                    email: "friend@example.com",
                    role: "user",
                    status: "approved",
                },
            })
        );
        expect(forbidden.statusCode).toBe(403);

        // Admin allowed
        const res = await rest.handle(
            { method: "GET", path: "/admin/usage" },
            undefined,
            undefined,
            async () => ({
                auth: {
                    user_id: "u-admin",
                    email: "admin@example.com",
                    role: "admin",
                    status: "approved",
                },
            })
        );
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body!);

        expect(body.quota_resets_at).toBe("2026-12-25T00:00:00.000Z");
        expect(body.summary).toEqual({
            total_users: 3,
            approved_users: 2,
            revoked_users: 1,
            active_last_24h: 1,
            active_last_7d: 2,
            jobs_today: 4,
            total_episodes_processed: 3,
            total_episodes_completed: 1,
            total_episodes_in_progress: 1,
            total_episodes_stale: 0,
            total_episodes_failed: 1,
            episodes_completed_24h: 1,
            episodes_failed_24h: 0,
            total_ads_removed_seconds: 120,
            total_clean_audio_seconds: 1800,
            total_subscriptions: 3,
            total_open_flags: 1,
            total_llm_input_tokens: 1000,
            total_llm_output_tokens: 200,
        });

        expect(body.users.map((u: any) => u.user_id)).toEqual([
            "u-admin",
            "u-friend",
            "u-revoked",
        ]);
        expect(body.users[0]).toMatchObject({
            user_id: "u-admin",
            jobs_today: 3,
            daily_job_limit: 20,
            episodes_processed_count: 5,
            audio_plays_count: 9,
            subscription_count: 2,
            flags_submitted_count: 0,
        });
        expect(body.users[1]).toMatchObject({
            user_id: "u-friend",
            jobs_today: 1,
            episodes_processed_count: 1, // derived from requested_by_user_id fallback
            audio_plays_count: 2,
            subscription_count: 1,
            flags_submitted_count: 1,
        });
    });

    it("separates stale jobs from running, excludes revoked users from active KPI, and reflects viewer activity immediately", async () => {
        const now = new Date("2026-12-26T15:00:00.000Z");

        const handler = createGetUsageAdminHandler({
            usersDb: {
                scanAll: jest.fn().mockResolvedValue([
                    {
                        user_id: "u-admin",
                        email: "admin@example.com",
                        role: "admin",
                        status: "approved",
                        created_at: "2026-12-01T00:00:00.000Z",
                        updated_at: "2026-12-01T00:00:00.000Z",
                        // Stale DB value before concurrent recordUserActivity finishes
                        last_active_at: "2026-12-20T00:00:00.000Z",
                    },
                    {
                        user_id: "u-revoked-recent",
                        email: "revoked@example.com",
                        role: "user",
                        status: "revoked",
                        created_at: "2026-12-01T00:00:00.000Z",
                        updated_at: "2026-12-26T14:00:00.000Z",
                        last_active_at: "2026-12-26T13:30:00.000Z",
                    },
                ]),
            },
            userPodcastsDb: {
                scanAll: jest.fn().mockResolvedValue([]),
            },
            episodeDb: {
                scanAll: jest.fn().mockResolvedValue([
                    {
                        episode_guid: "ep-running",
                        extraction_status: transactionStatus.Transcribing,
                        updated_at: "2026-12-26T14:55:00.000Z",
                    },
                    {
                        episode_guid: "ep-stale-old",
                        extraction_status: transactionStatus.Transcribing,
                        updated_at: "2026-12-25T10:00:00.000Z",
                    },
                    {
                        episode_guid: "ep-stale-missing-ts",
                        extraction_status: transactionStatus.Pending,
                    },
                    {
                        episode_guid: "ep-done-24h",
                        extraction_status: transactionStatus.Completed,
                        ad_removal_completed_at: "2026-12-26T12:00:00.000Z",
                    },
                    {
                        episode_guid: "ep-done-old",
                        extraction_status: transactionStatus.Completed,
                        ad_removal_completed_at: "2026-12-20T12:00:00.000Z",
                    },
                    {
                        episode_guid: "ep-err-24h",
                        extraction_status: transactionStatus.Error,
                        updated_at: "2026-12-26T10:00:00.000Z",
                    },
                ]),
            },
            getDailyQuotaCounts: jest.fn().mockResolvedValue(new Map()),
            dailyLimit: 20,
            now: () => now,
        });

        const res = await handler.handle({
            method: "GET",
            path: "/admin/usage",
            pathParams: {},
            auth: {
                user_id: "u-admin",
                email: "admin@example.com",
                role: "admin",
                status: "approved",
            },
        });

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body!);

        // Viewing admin counts as active immediately; revoked user does NOT inflate active KPI
        expect(body.summary.approved_users).toBe(1);
        expect(body.summary.revoked_users).toBe(1);
        expect(body.summary.active_last_24h).toBe(1);
        expect(body.summary.active_last_7d).toBe(1);
        expect(body.users[0].user_id).toBe("u-admin");
        expect(body.users[0].last_active_at).toBe("2026-12-26T15:00:00.000Z");

        // Stale in-progress episodes are separated from actively running ones
        expect(body.summary.total_episodes_in_progress).toBe(1);
        expect(body.summary.total_episodes_stale).toBe(2);
        expect(body.summary.total_episodes_completed).toBe(2);
        expect(body.summary.episodes_completed_24h).toBe(1);
        expect(body.summary.total_episodes_failed).toBe(1);
        expect(body.summary.episodes_failed_24h).toBe(1);
        expect(body.quota_resets_at).toBe("2026-12-27T00:00:00.000Z");
    });

    it("records audio play usage when authenticated user fetches clean audio", async () => {
        const recordUsage = jest.fn().mockResolvedValue(undefined);
        const handler = createGetEpisodeAudioHandler({
            episodeDb: {
                read: jest.fn().mockResolvedValue({
                    episode_guid: "ep-1",
                    podcast_id: "p1",
                    title: "Ep 1",
                    description: "",
                    date_published: "2026-12-24T00:00:00.000Z",
                    mp3_rss_link: "https://example.com/ep1.mp3",
                    extraction_status: transactionStatus.Completed,
                    clean_audio_s3_path: "p1/ep-1/clean_audio.mp3",
                    clean_audio_duration_seconds: 600,
                    ads_removed_seconds: 30,
                }),
            },
            signUrl: jest.fn().mockResolvedValue("https://s3.example.com/clean.mp3") as any,
            recordUsage,
        });

        const res = await handler.handle({
            method: "GET",
            path: "/episodes/ep-1/audio",
            pathParams: { episodeId: "ep-1" },
            queryParams: { variant: "clean" },
            auth: {
                user_id: "u-1",
                email: "u1@example.com",
                role: "user",
                status: "approved",
            },
        });
        expect(res.statusCode).toBe(200);
        expect(recordUsage).toHaveBeenCalledWith("u-1");
    });

    it("preserves existing usage counters when re-inviting an existing user", async () => {
        const write = jest.fn().mockResolvedValue(undefined);
        const handler = createInviteUserAdminHandler({
            cognito: {
                send: jest
                    .fn()
                    .mockRejectedValueOnce(
                        Object.assign(new Error("exists"), {
                            name: "UsernameExistsException",
                        })
                    )
                    .mockResolvedValueOnce({
                        Username: "u-existing",
                        UserAttributes: [{ Name: "sub", Value: "u-existing" }],
                    })
                    .mockResolvedValueOnce({}),
            } as any,
            ses: { send: jest.fn().mockResolvedValue({}) } as any,
            usersDb: {
                read: jest.fn().mockResolvedValue({
                    user_id: "u-existing",
                    email: "friend@example.com",
                    role: "user",
                    status: "revoked",
                    created_at: "2026-12-01T00:00:00.000Z",
                    updated_at: "2026-12-05T00:00:00.000Z",
                    last_active_at: "2026-12-20T10:00:00.000Z",
                    episodes_processed_count: 7,
                    last_processed_at: "2026-12-20T09:00:00.000Z",
                    audio_plays_count: 14,
                    last_played_at: "2026-12-20T10:00:00.000Z",
                }),
                write,
            } as any,
            userPoolId: "us-east-1_pool",
            fromEmail: "",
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
            body: { email: "friend@example.com", role: "admin" },
        });

        expect(res.statusCode).toBe(201);
        expect(write).toHaveBeenCalledWith(
            expect.objectContaining({
                user_id: "u-existing",
                role: "admin",
                status: "approved",
                created_at: "2026-12-01T00:00:00.000Z",
                last_active_at: "2026-12-20T10:00:00.000Z",
                episodes_processed_count: 7,
                audio_plays_count: 14,
            })
        );
    });
});
