import {
    buildSharedFeedCacheId,
    clearRegistryCache,
    fetchAndParsePodcastFeed,
    parseItunesDuration,
    parseRssFeedXml,
} from "../restHandlers/registry.handler";

describe("registry RSS parser", () => {
    it("parses itunes:duration in HH:MM:SS, MM:SS, and seconds", () => {
        expect(parseItunesDuration("01:52:11")).toBe(6731);
        expect(parseItunesDuration("45:30")).toBe(2730);
        expect(parseItunesDuration("120")).toBe(120);
        expect(parseItunesDuration("")).toBeUndefined();
    });

    it("parses single-item and multi-item RSS feeds cleanly", () => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Test Car Pod</title>
    <itunes:author>Host Name</itunes:author>
    <description><![CDATA[<p>Weekly car talk</p>]]></description>
    <itunes:image href="https://example.com/art.jpg" />
    <item>
      <title>Ep 100</title>
      <guid isPermaLink="false">ep-100-guid</guid>
      <pubDate>Mon, 22 Dec 2026 12:00:00 GMT</pubDate>
      <description>Talking about cars</description>
      <itunes:duration>01:02:03</itunes:duration>
      <enclosure url="https://cdn.example.com/ep100.mp3" type="audio/mpeg" length="12345" />
    </item>
  </channel>
</rss>`;

        const feed = parseRssFeedXml(xml, "https://example.com/feed.xml", 10);
        expect(feed.title).toBe("Test Car Pod");
        expect(feed.author).toBe("Host Name");
        expect(feed.image_url).toBe("https://example.com/art.jpg");
        expect(feed.episodes).toHaveLength(1);
        expect(feed.episodes[0]).toEqual({
            raw_guid: "ep-100-guid",
            title: "Ep 100",
            description: "Talking about cars",
            date_published: "2026-12-22T12:00:00.000Z",
            mp3_rss_link: "https://cdn.example.com/ep100.mp3",
            duration_seconds: 3723,
        });
    });

    it("preserves full descriptions longer than 500 characters", () => {
        const longText = "Show note segment. ".repeat(60).trim();
        expect(longText.length).toBeGreaterThan(500);
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Show</title>
    <item>
      <title>Ep Long</title>
      <guid>long-guid</guid>
      <description>${longText}</description>
      <enclosure url="https://cdn.example.com/long.mp3" type="audio/mpeg" />
    </item>
  </channel>
</rss>`;
        const feed = parseRssFeedXml(xml, "https://example.com/feed.xml", 10);
        expect(feed.episodes[0].description).toBe(longText);
    });

    it("uses shared DynamoDB cache, 304 Not Modified refresh, and stale fallback on error", async () => {
        clearRegistryCache();
        const rssUrl = "https://example.com/shared-feed.xml";
        const now = Date.parse("2026-12-23T12:00:00.000Z");
        const cachedRecord = {
            id: buildSharedFeedCacheId(rssUrl),
            rss_url: rssUrl,
            title: "Cached Show",
            description: "Desc",
            episodes: [
                {
                    raw_guid: "g1",
                    title: "Cached Ep 1",
                    description: "Ep desc",
                    date_published: "2026-12-23T10:00:00.000Z",
                    mp3_rss_link: "https://cdn.example.com/1.mp3",
                },
            ],
            etag: '"v1"',
            fetched_at: now - 60_000, // 1m old -> fresh
        };

        const fetchFreshMock = jest.fn();
        const feed1 = await fetchAndParsePodcastFeed(rssUrl, 10, {
            cacheDb: { read: jest.fn().mockResolvedValue(cachedRecord), write: jest.fn() },
            fetchFeed: fetchFreshMock,
            now: () => now,
        });
        expect(feed1.title).toBe("Cached Show");
        expect(fetchFreshMock).not.toHaveBeenCalled();

        // Expired fresh window (10m old) -> 304 Not Modified reuses cached episodes
        clearRegistryCache();
        const writeMock = jest.fn().mockResolvedValue(undefined);
        const fetch304Mock = jest.fn().mockResolvedValue({ status: 304, data: "" });
        const feed2 = await fetchAndParsePodcastFeed(rssUrl, 10, {
            cacheDb: {
                read: jest.fn().mockResolvedValue({
                    ...cachedRecord,
                    fetched_at: now - 10 * 60_000,
                }),
                write: writeMock,
            },
            fetchFeed: fetch304Mock,
            now: () => now,
        });
        expect(feed2.episodes[0].title).toBe("Cached Ep 1");
        expect(fetch304Mock).toHaveBeenCalledWith(
            rssUrl,
            expect.objectContaining({
                allowNotModified: true,
                headers: expect.objectContaining({ "If-None-Match": '"v1"' }),
            })
        );
        expect(writeMock).toHaveBeenCalledTimes(1);

        // Upstream timeout -> falls back to stale DB record
        clearRegistryCache();
        const feed3 = await fetchAndParsePodcastFeed(rssUrl, 10, {
            cacheDb: {
                read: jest.fn().mockResolvedValue({
                    ...cachedRecord,
                    fetched_at: now - 30 * 60_000,
                }),
                write: jest.fn(),
            },
            fetchFeed: jest.fn().mockRejectedValue(new Error("ETIMEDOUT")),
            now: () => now,
        });
        expect(feed3.episodes[0].title).toBe("Cached Ep 1");
    });

    it("rejects non-http(s) enclosure/image URLs, preserves XML entities, and bounds entity expansion", () => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE rss [
  <!ENTITY a "aaaaaaaaaa">
  <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
  <!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">
]>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Car &amp; Driver &c;</title>
    <itunes:image href="javascript:alert(1)" />
    <item>
      <title>Bad Scheme</title>
      <guid>g-bad</guid>
      <enclosure url="javascript:alert(1)" type="audio/mpeg" />
    </item>
    <item>
      <title>File Scheme</title>
      <guid>g-file</guid>
      <enclosure url="file:///etc/passwd" type="audio/mpeg" />
    </item>
    <item>
      <title>Good Episode</title>
      <guid>g-good</guid>
      <enclosure url="https://cdn.example.com/good.mp3" type="audio/mpeg" />
    </item>
  </channel>
</rss>`;

        const feed = parseRssFeedXml(xml, "https://example.com/feed.xml", 10);
        expect(feed.image_url).toBeUndefined();
        expect(feed.title).toContain("Car & Driver");
        expect(feed.title.length).toBeLessThan(200);
        expect(feed.episodes.map((e) => e.raw_guid)).toEqual(["g-good"]);
    });

    it("parses large feeds with more than 500 standard XML entities while still capping custom entity amplification", () => {
        const itemsXml = Array.from({ length: 150 }, (_, idx) => `
    <item>
      <title>Episode ${idx + 1}: Cars &amp; Coffee &amp; More</title>
      <guid>ep-${idx + 1}</guid>
      <description>Links &amp; notes &amp; sponsors &amp; chapters for episode ${idx + 1}</description>
      <enclosure url="https://cdn.example.com/ep-${idx + 1}.mp3?a=1&amp;b=2" type="audio/mpeg" />
    </item>`).join("");

        const largeFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Show &amp; Friends</title>
    ${itemsXml}
  </channel>
</rss>`;

        const feed = parseRssFeedXml(largeFeedXml, "https://example.com/large.xml", 15);
        expect(feed.title).toBe("Show & Friends");
        expect(feed.episodes).toHaveLength(15);
        expect(feed.episodes[0].title).toBe("Episode 1: Cars & Coffee & More");
        expect(feed.episodes[0].mp3_rss_link).toBe("https://cdn.example.com/ep-1.mp3?a=1&b=2");

        const bombXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE rss [
  <!ENTITY big "${"A".repeat(1500)}">
]>
<rss version="2.0">
  <channel>
    <title>${"&big;".repeat(60)}</title>
  </channel>
</rss>`;

        expect(() => parseRssFeedXml(bombXml, "https://example.com/bomb.xml", 10)).toThrow(
            /Expanded content length limit exceeded/i
        );
    });
});
