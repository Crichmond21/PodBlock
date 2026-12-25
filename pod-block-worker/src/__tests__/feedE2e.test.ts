import axios from "axios";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import { createGetMyFeedHandler } from "../restHandlers/me.handler";
import {
    clearRegistryCache,
    createFetchPodcastFeedHandler,
    fetchAndParsePodcastFeed,
} from "../restHandlers/registry.handler";
import { computeDeterministicEpisodeId } from "../utils/episodeId";
import { RestHandler } from "../utils/restHandler";
import { transactionStatus } from "../utils/transactionHandler";
import {
    DEFAULT_MAX_REDIRECTS,
    safeDownloadAudioToFile,
    safeFetchTextWithMetadata,
} from "../utils/urlValidator";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const PUBLIC_DNS = async (hostname: string) => {
    if (hostname === "imds.evil.test") {
        return [{ address: "169.254.169.254", family: 4 }];
    }
    return [{ address: "151.101.1.69", family: 4 }];
};

function buildMegaphoneStyleFeedXml(episodeCount: number): string {
    const baseMs = Date.parse("2026-12-25T12:00:00.000Z");
    const items = Array.from({ length: episodeCount }, (_, i) => {
        const epNum = episodeCount - i;
        const pubDate = new Date(baseMs - i * 7 * 24 * 3600 * 1000).toUTCString();
        return `
    <item>
      <title>Cars &amp; Auctions &amp; Road Tests EP${epNum}</title>
      <guid isPermaLink="false">megaphone-guid-${epNum}</guid>
      <pubDate>${pubDate}</pubDate>
      <description><![CDATA[<p>Show notes &amp; links &amp; sponsors for episode ${epNum}.</p>]]></description>
      <itunes:summary>Summary &amp; timestamps &amp; Q&amp;A for episode ${epNum}</itunes:summary>
      <itunes:duration>01:12:34</itunes:duration>
      <enclosure url="https://pdst.fm/e/hop1.example.com/ep-${epNum}.mp3?a=1&amp;b=2" type="audio/mpeg" length="61510029" />
    </item>`;
    }).join("");

    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>THIS CAR POD! with Doug DeMuro &amp; Friends!</title>
    <itunes:author>Doug DeMuro</itunes:author>
    <description>Weekly automotive talk &amp; news &amp; reviews</description>
    <itunes:image href="https://megaphone-images.example.com/art.jpg?w=3000&amp;h=3000" />
    ${items}
  </channel>
</rss>`;
}

function buildSecondShowFeedXml(): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Daily Tech Brief</title>
    <itunes:author>Tech Network</itunes:author>
    <description>Short daily episodes</description>
    <itunes:image href="https://cdn.example.com/tech.jpg" />
    <item>
      <title>Breaking AI News</title>
      <guid>tech-guid-1</guid>
      <pubDate>Thu, 24 Dec 2026 15:00:00 GMT</pubDate>
      <description>Latest headlines</description>
      <itunes:duration>22:15</itunes:duration>
      <enclosure url="https://cdn.example.com/tech-1.mp3" type="audio/mpeg" />
    </item>
    <item>
      <title>Duplicate Entry Same Guid</title>
      <guid>tech-guid-1</guid>
      <pubDate>Thu, 24 Dec 2026 14:00:00 GMT</pubDate>
      <description>Should be deduplicated</description>
      <enclosure url="https://cdn.example.com/tech-1-dup.mp3" type="audio/mpeg" />
    </item>
  </channel>
</rss>`;
}

function createInMemoryCacheDb() {
    const store = new Map<string, any>();
    return {
        store,
        read: jest.fn(async ({ id }: { id: string }) => store.get(id) ?? null),
        write: jest.fn(async (item: any) => {
            store.set(item.id, item);
        }),
    };
}

describe("Feed pipeline E2E (RestHandler -> handlers -> redirects -> XML -> cache)", () => {
    beforeEach(() => {
        clearRegistryCache();
        mockedAxios.mockReset();
    });

    it("loads multi-show /me/feed end-to-end across redirects, >500 XML entities, record matching, dedup, and sorting", async () => {
        const carPodXml = buildMegaphoneStyleFeedXml(145);
        expect((carPodXml.match(/&amp;/g) || []).length).toBeGreaterThan(1000);
        const techXml = buildSecondShowFeedXml();

        const carPodRssUrl = "https://feeds.megaphone.example.com/car-pod";
        const techRssUrl = "https://feeds.simplecast.example.com/tech";

        mockedAxios.mockImplementation(async (config: any) => {
            if (config.url === carPodRssUrl) {
                return {
                    status: 302,
                    headers: { location: "https://cdn.megaphone.example.com/car-pod-v2.xml" },
                    data: "",
                };
            }
            if (config.url === "https://cdn.megaphone.example.com/car-pod-v2.xml") {
                return {
                    status: 200,
                    headers: {
                        etag: '"car-v1"',
                        "last-modified": "Fri, 25 Dec 2026 12:00:00 GMT",
                    },
                    data: carPodXml,
                };
            }
            if (config.url === techRssUrl) {
                return {
                    status: 200,
                    headers: { etag: '"tech-v1"' },
                    data: techXml,
                };
            }
            throw new Error(`Unexpected URL: ${config.url}`);
        });

        const cacheDb = createInMemoryCacheDb();
        let nowMs = Date.parse("2026-12-25T13:00:00.000Z");

        const fetchFeed = (rssUrl: string, limit: number) =>
            fetchAndParsePodcastFeed(rssUrl, limit, {
                cacheDb,
                now: () => nowMs,
                fetchFeed: (url, opts) =>
                    safeFetchTextWithMetadata(url, { ...opts, dnsLookup: PUBLIC_DNS }),
            });

        const carPodId = "itunes_1737487546";
        const processedCarEpId = computeDeterministicEpisodeId(carPodId, "megaphone-guid-145");

        const rest = new RestHandler();
        rest.register(
            createFetchPodcastFeedHandler({
                cacheDb,
                now: () => nowMs,
                fetchFeed: (url, opts) =>
                    safeFetchTextWithMetadata(url, { ...opts, dnsLookup: PUBLIC_DNS }),
            })
        );
        rest.register(
            createGetMyFeedHandler({
                userPodcastsDb: {
                    query: jest.fn().mockResolvedValue({
                        items: [
                            {
                                user_id: "user-1",
                                podcast_id: carPodId,
                                title: "THIS CAR POD! with Doug DeMuro & Friends!",
                                image_url: "https://cdn.example.com/car.jpg",
                                rss_url: carPodRssUrl,
                                source: "itunes",
                                saved_at: "2026-12-20T00:00:00.000Z",
                            },
                            {
                                user_id: "user-1",
                                podcast_id: "itunes_999",
                                title: "Daily Tech Brief",
                                image_url: "https://cdn.example.com/tech.jpg",
                                rss_url: techRssUrl,
                                source: "itunes",
                                saved_at: "2026-12-21T00:00:00.000Z",
                            },
                        ],
                    }),
                },
                fetchFeed,
                listEpisodes: jest.fn(async (podcastId: string) => {
                    if (podcastId !== carPodId) return [];
                    return [
                        {
                            episode_id: processedCarEpId,
                            raw_guid: "megaphone-guid-145",
                            podcast_id: carPodId,
                            title: "Cars & Auctions & Road Tests EP145",
                            description: "desc",
                            date_published: "2026-12-25T12:00:00.000Z",
                            status: transactionStatus.Completed,
                            chunk_count: 5,
                            completed_chunks: 5,
                            clean_audio_duration_seconds: 3900,
                            ads_removed_seconds: 420,
                            ad_count: 3,
                            updated_at: "2026-12-25T12:30:00.000Z",
                            error_message: null as string | null,
                        },
                    ];
                }),
            })
        );

        const auth = async () => ({
            auth: {
                user_id: "user-1",
                email: "carter@example.com",
                role: "admin" as const,
                status: "approved" as const,
            },
        });

        // 1. Combined /me/feed succeeds with 0 warnings
        const feedRes = await rest.handle(
            { method: "GET", path: "/me/feed" },
            { episodesPerPodcast: "5" },
            undefined,
            auth
        );
        expect(feedRes.statusCode).toBe(200);
        const body = JSON.parse(feedRes.body!);
        expect(body.warnings).toEqual([]);
        expect(body.subscriptions).toHaveLength(2);
        // 5 car pod episodes + 1 deduplicated tech episode = 6
        expect(body.items).toHaveLength(6);

        // Newest-first chronological order: Dec 25 Car Pod EP145 -> Dec 24 Tech -> Dec 18 Car Pod EP144
        expect(body.items[0].title).toBe("Cars & Auctions & Road Tests EP145");
        expect(body.items[0].mp3_rss_link).toBe(
            "https://pdst.fm/e/hop1.example.com/ep-145.mp3?a=1&b=2"
        );
        expect(body.items[0].record?.status).toBe("Completed");
        expect(body.items[0].record?.ads_removed_seconds).toBe(420);
        expect(body.items[1].title).toBe("Breaking AI News");
        expect(body.items[1].record).toBeNull();
        expect(body.items[2].title).toBe("Cars & Auctions & Road Tests EP144");

        // Shared DynamoDB cache was populated for both feeds
        expect(cacheDb.store.size).toBe(2);

        // 2. Direct /podcasts/feed hits warm cache without extra upstream calls
        const callsAfterFirstLoad = mockedAxios.mock.calls.length;
        const singleRes = await rest.handle(
            { method: "GET", path: "/podcasts/feed" },
            { rssUrl: carPodRssUrl, limit: "3" },
            undefined,
            auth
        );
        expect(singleRes.statusCode).toBe(200);
        const singleBody = JSON.parse(singleRes.body!);
        expect(singleBody.title).toBe("THIS CAR POD! with Doug DeMuro & Friends!");
        expect(singleBody.episodes).toHaveLength(3);
        expect(mockedAxios.mock.calls.length).toBe(callsAfterFirstLoad);

        // 3. After cache expires (10 min later), conditional GET gets 304 Not Modified and serves feed
        clearRegistryCache();
        nowMs += 10 * 60 * 1000;
        mockedAxios.mockImplementation(async (config: any) => {
            if (config.url === carPodRssUrl) {
                expect(config.headers["If-None-Match"]).toBe('"car-v1"');
                return { status: 304, headers: { etag: '"car-v1"' }, data: "" };
            }
            throw new Error("Upstream temporarily down");
        });

        const revalidatedRes = await rest.handle(
            { method: "GET", path: "/podcasts/feed" },
            { rssUrl: carPodRssUrl, limit: "2" },
            undefined,
            auth
        );
        expect(revalidatedRes.statusCode).toBe(200);
        expect(JSON.parse(revalidatedRes.body!).episodes).toHaveLength(2);

        // 4. Stale fallback serves cached episodes if upstream errors out
        clearRegistryCache();
        nowMs += 10 * 60 * 1000;
        mockedAxios.mockRejectedValue(new Error("ECONNRESET"));
        const fallbackRes = await rest.handle(
            { method: "GET", path: "/podcasts/feed" },
            { rssUrl: carPodRssUrl, limit: "2" },
            undefined,
            auth
        );
        expect(fallbackRes.statusCode).toBe(200);
        expect(JSON.parse(fallbackRes.body!).episodes).toHaveLength(2);
    });

    it("degrades gracefully in /me/feed when one subscribed podcast fails while others succeed", async () => {
        const goodUrl = "https://feeds.example.com/good.xml";
        const brokenUrl = "https://feeds.example.com/broken.xml";

        mockedAxios.mockImplementation(async (config: any) => {
            if (config.url === goodUrl) {
                return { status: 200, headers: {}, data: buildSecondShowFeedXml() };
            }
            throw new Error("Request failed with status code 503");
        });

        const cacheDb = createInMemoryCacheDb();
        const rest = new RestHandler();
        rest.register(
            createGetMyFeedHandler({
                userPodcastsDb: {
                    query: jest.fn().mockResolvedValue({
                        items: [
                            {
                                user_id: "user-1",
                                podcast_id: "p-good",
                                title: "Daily Tech Brief",
                                image_url: "https://cdn.example.com/tech.jpg",
                                rss_url: goodUrl,
                                source: "rss",
                                saved_at: "2026-12-20T00:00:00.000Z",
                            },
                            {
                                user_id: "user-1",
                                podcast_id: "p-broken",
                                title: "Offline Show",
                                image_url: "https://cdn.example.com/off.jpg",
                                rss_url: brokenUrl,
                                source: "rss",
                                saved_at: "2026-12-20T00:00:00.000Z",
                            },
                        ],
                    }),
                },
                fetchFeed: (rssUrl, limit) =>
                    fetchAndParsePodcastFeed(rssUrl, limit, {
                        cacheDb,
                        fetchFeed: (url, opts) =>
                            safeFetchTextWithMetadata(url, { ...opts, dnsLookup: PUBLIC_DNS }),
                    }),
                listEpisodes: jest.fn().mockResolvedValue([]),
            })
        );

        const res = await rest.handle(
            { method: "GET", path: "/me/feed" },
            undefined,
            undefined,
            async () => ({
                auth: {
                    user_id: "user-1",
                    email: "u@example.com",
                    role: "user",
                    status: "approved",
                },
            })
        );

        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body!);
        expect(body.items).toHaveLength(1);
        expect(body.items[0].title).toBe("Breaking AI News");
        expect(body.warnings).toEqual(["Could not load RSS feed for Offline Show"]);
    });

    it("downloads episode audio across an 8-hop tracking redirect chain and blocks mid-chain SSRF redirects", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "podblock-e2e-audio-"));
        const outPath = path.join(tmpDir, "episode.mp3");
        const fakeMp3Payload = Buffer.from("ID3\x03\x00fake-mp3-audio-payload");

        try {
            // 8 tracking redirects (like pdst -> clrtpod -> pscrb -> ... -> megaphone)
            let hopCount = 0;
            mockedAxios.mockImplementation(async (config: any) => {
                hopCount += 1;
                if (hopCount <= 8) {
                    return {
                        status: 302,
                        headers: {
                            location: `https://tracker-${hopCount}.example.com/ep.mp3`,
                        },
                        data: { destroy: jest.fn() },
                    };
                }
                expect(config.url).toBe("https://tracker-8.example.com/ep.mp3");
                return {
                    status: 200,
                    headers: { "content-length": String(fakeMp3Payload.length) },
                    data: Readable.from([fakeMp3Payload]),
                };
            });

            expect(DEFAULT_MAX_REDIRECTS).toBeGreaterThanOrEqual(8);
            await safeDownloadAudioToFile("https://pdst.example.com/start.mp3", outPath, {
                dnsLookup: PUBLIC_DNS,
            });
            expect(hopCount).toBe(9);
            expect(fs.readFileSync(outPath)).toEqual(fakeMp3Payload);

            // Mid-chain redirect to AWS IMDS must be rejected
            mockedAxios.mockImplementationOnce(async () => ({
                status: 302,
                headers: { location: "http://imds.evil.test/latest/meta-data/" },
                data: { destroy: jest.fn() },
            }));
            await expect(
                safeDownloadAudioToFile("https://pdst.example.com/ssrf.mp3", outPath, {
                    dnsLookup: PUBLIC_DNS,
                })
            ).rejects.toThrow(/private\/reserved IP/i);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
