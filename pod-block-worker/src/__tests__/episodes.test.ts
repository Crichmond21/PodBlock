import {
    createGetEpisodeAudioHandler,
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
