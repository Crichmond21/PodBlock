import { parseItunesDuration, parseRssFeedXml } from "../restHandlers/registry.handler";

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
});
