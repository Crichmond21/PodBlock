import axios from "axios";
import { XMLParser } from "fast-xml-parser";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
} from "../utils/restHandler";
import { safeFetchText } from "../utils/urlValidator";

export interface RegistryPodcastResult {
    podcast_id: string;
    title: string;
    author?: string;
    image_url: string;
    rss_url: string;
    source: "itunes";
}

export interface ParsedFeedEpisode {
    raw_guid: string;
    title: string;
    description: string;
    date_published: string;
    mp3_rss_link: string;
    duration_seconds?: number;
}

export interface ParsedPodcastFeed {
    title: string;
    author?: string;
    description: string;
    image_url?: string;
    rss_url: string;
    episodes: ParsedFeedEpisode[];
}

function textValue(val: unknown): string {
    if (typeof val === "string") return val.trim();
    if (typeof val === "number") return String(val);
    if (val && typeof val === "object" && "#text" in val) {
        return String((val as Record<string, unknown>)["#text"] ?? "").trim();
    }
    return "";
}

function stripHtml(raw: string): string {
    return raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

export function parseItunesDuration(raw: unknown): number | undefined {
    const str = textValue(raw);
    if (!str) return undefined;
    if (/^\d+(\.\d+)?$/.test(str)) {
        const secs = Math.round(Number(str));
        return secs > 0 ? secs : undefined;
    }
    const parts = str.split(":").map(Number);
    if (parts.some((n) => Number.isNaN(n))) return undefined;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return undefined;
}

export function parseRssFeedXml(
    xml: string,
    rssUrl: string,
    limit: number = 15
): ParsedPodcastFeed {
    const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: "@_",
        isArray: (name) => name === "item",
    });

    const parsed = parser.parse(xml);
    const channel = parsed?.rss?.channel;
    if (!channel) {
        throw new Error("Invalid RSS XML: missing rss.channel");
    }

    const rawImage =
        channel["itunes:image"]?.["@_href"] ??
        textValue(channel.image?.url) ??
        "";

    const items: any[] = Array.isArray(channel.item) ? channel.item : [];
    const episodes: ParsedFeedEpisode[] = [];

    for (const item of items) {
        if (episodes.length >= limit) break;

        const enclosureObj = Array.isArray(item.enclosure)
            ? item.enclosure[0]
            : item.enclosure;
        const enclosureUrl = textValue(enclosureObj?.["@_url"]);
        if (!enclosureUrl) continue;

        const rawGuid = textValue(item.guid) || enclosureUrl;
        const title = textValue(item.title) || "Untitled Episode";
        const rawDesc =
            textValue(item["itunes:summary"]) ||
            textValue(item.description) ||
            "";
        const pubRaw = textValue(item.pubDate);
        const pubDate = pubRaw ? new Date(pubRaw) : new Date();
        const datePublished = Number.isNaN(pubDate.getTime())
            ? new Date().toISOString()
            : pubDate.toISOString();

        episodes.push({
            raw_guid: rawGuid,
            title,
            description: stripHtml(rawDesc).slice(0, 500),
            date_published: datePublished,
            mp3_rss_link: enclosureUrl,
            duration_seconds: parseItunesDuration(item["itunes:duration"]),
        });
    }

    return {
        title: textValue(channel.title) || "Untitled Podcast",
        author: textValue(channel["itunes:author"]) || undefined,
        description: stripHtml(
            textValue(channel.description) || textValue(channel["itunes:summary"])
        ).slice(0, 500),
        image_url: rawImage || undefined,
        rss_url: rssUrl,
        episodes,
    };
}

export const SearchPodcastsHandler: apiCallHandler = {
    path: "/podcasts/search",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const q = ctx.queryParams?.q?.trim();
            if (!q) {
                return jsonResponse(400, { message: "Missing search query parameter q" });
            }

            const response = await axios.get("https://itunes.apple.com/search", {
                params: {
                    media: "podcast",
                    entity: "podcast",
                    limit: 15,
                    term: q,
                },
                timeout: 8000,
            });

            const results = Array.isArray(response.data?.results)
                ? response.data.results
                : [];

            const items: RegistryPodcastResult[] = results
                .filter(
                    (r: any) =>
                        typeof r.feedUrl === "string" &&
                        r.feedUrl.trim().length > 0 &&
                        r.collectionId !== undefined
                )
                .map((r: any) => ({
                    podcast_id: `itunes_${r.collectionId}`,
                    title: String(r.collectionName || r.trackName || "Untitled"),
                    author:
                        typeof r.artistName === "string" ? r.artistName : undefined,
                    image_url: String(
                        r.artworkUrl600 || r.artworkUrl100 || ""
                    ),
                    rss_url: String(r.feedUrl),
                    source: "itunes" as const,
                }));

            return jsonResponse(200, { items });
        } catch (error) {
            console.error("Error searching podcast registry:", error);
            return jsonResponse(502, {
                message: "Failed to search public podcast registry",
            });
        }
    },
};

export const FetchPodcastFeedHandler: apiCallHandler = {
    path: "/podcasts/feed",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const rssUrl = ctx.queryParams?.rssUrl?.trim();
            if (!rssUrl) {
                return jsonResponse(400, { message: "Missing rssUrl query parameter" });
            }

            const limitParam = ctx.queryParams?.limit
                ? Number(ctx.queryParams.limit)
                : 15;
            const limit = Number.isFinite(limitParam)
                ? Math.max(1, Math.min(50, limitParam))
                : 15;

            let xml: string;
            try {
                xml = await safeFetchText(rssUrl, {
                    timeoutMs: 10_000,
                    maxBytes: 5 * 1024 * 1024,
                    headers: {
                        Accept: "application/rss+xml, application/xml, text/xml, */*",
                        "User-Agent": "PodBlock/1.0",
                    },
                });
            } catch (fetchErr) {
                return jsonResponse(400, {
                    message:
                        fetchErr instanceof Error
                            ? fetchErr.message
                            : "Failed to fetch RSS URL",
                });
            }

            const feed = parseRssFeedXml(xml, rssUrl, limit);
            return jsonResponse(200, feed);
        } catch (error) {
            console.error("Error parsing podcast RSS feed:", error);
            return jsonResponse(400, {
                message:
                    error instanceof Error
                        ? error.message
                        : "Invalid podcast RSS feed",
            });
        }
    },
};
