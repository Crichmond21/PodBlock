import axios from "axios";
import { createGetMyFeedHandler } from "../restHandlers/me.handler";
import {
    clearRegistryCache,
    createFetchPodcastFeedHandler,
    fetchAndParsePodcastFeed,
} from "../restHandlers/registry.handler";
import { RestHandler } from "../utils/restHandler";
import { assertSafeExternalUrl, DEFAULT_MAX_REDIRECTS } from "../utils/urlValidator";

/**
 * Live end-to-end tests against real production podcast feeds across multiple
 * hosting platforms (Megaphone, Simplecast, NPR, FeedBurner).
 *
 * Run via: npm run test:e2e:feeds
 * Intentionally excluded from default `npm test` so third-party host outages
 * cannot block deterministic unit/CI checks.
 */
const LIVE_SHOWS = [
    {
        podcast_id: "itunes_1737487546",
        title: "THIS CAR POD! with Doug DeMuro & Friends!",
        host: "Megaphone",
        rss_url: "https://feeds.megaphone.fm/TBIEA9794787572",
        image_url: "https://megaphone-images.spotifycdn.com/placeholder.jpg",
    },
    {
        podcast_id: "itunes_1200361736",
        title: "The Daily",
        host: "Simplecast",
        rss_url: "https://feeds.simplecast.com/Sl5CSM3S",
        image_url: "https://image.simplecastcdn.com/placeholder.jpg",
    },
    {
        podcast_id: "itunes_290783428",
        title: "Planet Money",
        host: "NPR",
        rss_url: "https://feeds.npr.org/510289/podcast.xml",
        image_url: "https://media.npr.org/placeholder.jpg",
    },
    {
        podcast_id: "itunes_173001861",
        title: "Dan Carlin's Hardcore History",
        host: "FeedBurner",
        rss_url: "https://feeds.feedburner.com/dancarlin/history?format=xml",
        image_url: "https://www.dancarlin.com/placeholder.jpg",
    },
];

function createInMemoryCacheDb() {
    const store = new Map<string, any>();
    return {
        read: async ({ id }: { id: string }) => store.get(id) ?? null,
        write: async (item: any) => {
            store.set(item.id, item);
        },
    };
}

async function resolveAudioRedirectChain(startUrl: string): Promise<{
    hops: number;
    status: number;
    contentType: string;
}> {
    let currentUrl = startUrl;
    for (let hop = 0; hop <= DEFAULT_MAX_REDIRECTS; hop++) {
        await assertSafeExternalUrl(currentUrl);
        const res = await axios({
            method: "get",
            url: currentUrl,
            responseType: "stream",
            timeout: 15_000,
            maxRedirects: 0,
            headers: { "User-Agent": "PodBlock/1.0" },
            validateStatus: (status: number) => status >= 200 && status < 400,
        });
        res.data?.destroy?.();

        if (res.status >= 300 && res.status < 400) {
            const location = res.headers?.location;
            if (!location || typeof location !== "string") {
                throw new Error(`Redirect (${res.status}) missing Location header`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        return {
            hops: hop,
            status: res.status,
            contentType: String(res.headers?.["content-type"] ?? ""),
        };
    }

    throw new Error(`Exceeded maximum redirects (${DEFAULT_MAX_REDIRECTS})`);
}

describe("Live podcast feeds E2E", () => {
    beforeEach(() => {
        clearRegistryCache();
    });

    it(
        "loads all subscribed real-world feeds through GET /me/feed with zero warnings",
        async () => {
            const cacheDb = createInMemoryCacheDb();
            const rest = new RestHandler();
            rest.register(
                createGetMyFeedHandler({
                    userPodcastsDb: {
                        query: async () => ({
                            items: LIVE_SHOWS.map((show) => ({
                                user_id: "e2e-user",
                                podcast_id: show.podcast_id,
                                title: show.title,
                                image_url: show.image_url,
                                rss_url: show.rss_url,
                                source: "itunes" as const,
                                saved_at: "2026-12-25T00:00:00.000Z",
                            })),
                        }),
                    },
                    fetchFeed: (rssUrl, limit) =>
                        fetchAndParsePodcastFeed(rssUrl, limit, { cacheDb }),
                    listEpisodes: async () => [],
                })
            );

            const res = await rest.handle(
                { method: "GET", path: "/me/feed" },
                { episodesPerPodcast: "5" },
                undefined,
                async () => ({
                    auth: {
                        user_id: "e2e-user",
                        email: "e2e@example.com",
                        role: "user",
                        status: "approved",
                    },
                })
            );

            expect(res.statusCode).toBe(200);
            const body = JSON.parse(res.body!);
            expect(body.warnings).toEqual([]);
            expect(body.subscriptions).toHaveLength(LIVE_SHOWS.length);
            expect(body.items.length).toBeGreaterThanOrEqual(LIVE_SHOWS.length * 3);

            // Verify every subscribed show produced at least one episode
            const loadedPodcastIds = new Set(body.items.map((ep: any) => ep.podcast_id));
            for (const show of LIVE_SHOWS) {
                expect(loadedPodcastIds.has(show.podcast_id)).toBe(true);
            }

            // Verify chronological descending order
            for (let i = 1; i < body.items.length; i++) {
                const prev = Date.parse(body.items[i - 1].date_published);
                const curr = Date.parse(body.items[i].date_published);
                expect(prev).toBeGreaterThanOrEqual(curr);
            }
        },
        30_000
    );

    it.each(LIVE_SHOWS)(
        "fetches $host feed ($title) via GET /podcasts/feed and validates latest audio redirect chain",
        async (show) => {
            const cacheDb = createInMemoryCacheDb();
            const rest = new RestHandler();
            rest.register(createFetchPodcastFeedHandler({ cacheDb }));

            const res = await rest.handle(
                { method: "GET", path: "/podcasts/feed" },
                { rssUrl: show.rss_url, limit: "5" },
                undefined,
                async () => ({
                    auth: {
                        user_id: "e2e-user",
                        email: "e2e@example.com",
                        role: "user",
                        status: "approved",
                    },
                })
            );

            expect(res.statusCode).toBe(200);
            const feed = JSON.parse(res.body!);
            expect(feed.title.length).toBeGreaterThan(0);
            expect(feed.episodes.length).toBeGreaterThan(0);

            const latest = feed.episodes[0];
            expect(latest.raw_guid).toBeTruthy();
            expect(latest.title).toBeTruthy();
            expect(Number.isNaN(Date.parse(latest.date_published))).toBe(false);
            expect(latest.mp3_rss_link).toMatch(/^https?:\/\//);

            const audioRes = await resolveAudioRedirectChain(latest.mp3_rss_link);
            expect(audioRes.status).toBe(200);
            expect(audioRes.hops).toBeLessThanOrEqual(DEFAULT_MAX_REDIRECTS);
            expect(audioRes.contentType).toMatch(/audio\/|octet-stream/i);
        },
        30_000
    );
});
