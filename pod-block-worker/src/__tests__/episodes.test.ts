import { toEpisodeDetail } from "../restHandlers/episodes.handler";
import { transactionStatus } from "../utils/transactionHandler";

describe("episodes detail & audio helpers", () => {
    it("maps episode detail including ad_intervals, mp3_rss_link, and original availability", () => {
        const detail = toEpisodeDetail({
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
                    confidence: "high",
                    adType: "host_read",
                    sponsor: "Acme",
                    reason: "Host read sponsor break",
                },
            ],
        });

        expect(detail.episode_id).toBe("ep-1");
        expect(detail.mp3_rss_link).toBe("https://cdn.example.com/ep1.mp3");
        expect(detail.original_audio_available).toBe(true);
        expect(detail.ad_count).toBe(1);
        expect(detail.ad_intervals).toHaveLength(1);
        expect(detail.ad_intervals?.[0].sponsor).toBe("Acme");
    });
});
