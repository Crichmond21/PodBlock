import { z } from "zod";
import {
    SavedPodcastSchema,
    SavedPodcastSourceSchema,
} from "../types/user";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { computeDeterministicEpisodeId } from "../utils/episodeId";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
    parseLimit,
} from "../utils/restHandler";
import { assertSafeExternalUrl } from "../utils/urlValidator";
import { listEpisodesForPodcast } from "./episodes.handler";
import { fetchAndParsePodcastFeed } from "./registry.handler";

const USER_PODCASTS_TABLE =
    process.env.USER_PODCASTS_TABLE_NAME || "PodBlock-UserPodcasts";

const userPodcastsDb = new DynamoDBHandler(
    SavedPodcastSchema,
    USER_PODCASTS_TABLE
);

const SavePodcastBodySchema = z.object({
    title: z.string().min(1),
    author: z.string().optional(),
    description: z.string().optional(),
    image_url: z.url(),
    rss_url: z.url(),
    source: SavedPodcastSourceSchema.default("rss"),
});

export const GetMeHandler: apiCallHandler = {
    path: "/me",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        return jsonResponse(200, ctx.auth);
    },
};

export const ListMyPodcastsHandler: apiCallHandler = {
    path: "/me/podcasts",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const limit = parseLimit(ctx.queryParams?.limit, 50, 100);

            const result = await userPodcastsDb.query({
                keyConditionExpression: "user_id = :uid",
                expressionAttributeValues: {
                    ":uid": ctx.auth!.user_id,
                },
                limit,
            });

            return jsonResponse(200, { items: result.items });
        } catch (error) {
            console.error("Error listing saved podcasts:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export const SaveMyPodcastHandler: apiCallHandler = {
    path: "/me/podcasts/{podcastId}",
    method: "PUT",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const podcastId = ctx.pathParams.podcastId;
            if (!podcastId) {
                return jsonResponse(400, { message: "Missing podcastId path parameter" });
            }

            const parsed = SavePodcastBodySchema.safeParse(ctx.body);
            if (!parsed.success) {
                return jsonResponse(400, {
                    message: "Invalid podcast payload",
                    errors: parsed.error.issues,
                });
            }

            try {
                await assertSafeExternalUrl(parsed.data.rss_url);
                await assertSafeExternalUrl(parsed.data.image_url);
            } catch (urlError) {
                return jsonResponse(400, {
                    message:
                        urlError instanceof Error
                            ? urlError.message
                            : "Invalid external URL",
                });
            }

            const item = {
                user_id: ctx.auth!.user_id,
                podcast_id: podcastId,
                ...parsed.data,
                saved_at: new Date().toISOString(),
            };

            await userPodcastsDb.write(item);
            return jsonResponse(200, { podcast: item });
        } catch (error) {
            console.error("Error saving podcast:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export const DeleteMyPodcastHandler: apiCallHandler = {
    path: "/me/podcasts/{podcastId}",
    method: "DELETE",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const podcastId = ctx.pathParams.podcastId;
            if (!podcastId) {
                return jsonResponse(400, { message: "Missing podcastId path parameter" });
            }

            await userPodcastsDb.delete({
                user_id: ctx.auth!.user_id,
                podcast_id: podcastId,
            });
            return jsonResponse(204);
        } catch (error) {
            console.error("Error deleting saved podcast:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export interface GetMyFeedDeps {
    userPodcastsDb?: Pick<DynamoDBHandler<typeof SavedPodcastSchema>, "query">;
    fetchFeed?: typeof fetchAndParsePodcastFeed;
    listEpisodes?: typeof listEpisodesForPodcast;
}

export function createGetMyFeedHandler(deps: GetMyFeedDeps = {}): apiCallHandler {
    const subsDb = deps.userPodcastsDb ?? userPodcastsDb;
    const loadFeed = deps.fetchFeed ?? fetchAndParsePodcastFeed;
    const loadEpisodes = deps.listEpisodes ?? listEpisodesForPodcast;

    return {
        path: "/me/feed",
        method: "GET",
        handle: async (ctx: ApiRequestContext) => {
            try {
                const episodesPerPodcast = parseLimit(
                    ctx.queryParams?.episodesPerPodcast,
                    10,
                    25
                );
                const subsResult = await subsDb.query({
                    keyConditionExpression: "user_id = :uid",
                    expressionAttributeValues: {
                        ":uid": ctx.auth!.user_id,
                    },
                    limit: 50,
                });

                const subscriptions = subsResult.items;
                if (subscriptions.length === 0) {
                    return jsonResponse(200, {
                        subscriptions: [],
                        items: [],
                        warnings: [],
                    });
                }

                const warnings: string[] = [];
                const perShowLists = await Promise.all(
                    subscriptions.map(async (podcast) => {
                        const [rssRes, recordsRes] = await Promise.allSettled([
                            loadFeed(podcast.rss_url, episodesPerPodcast),
                            loadEpisodes(podcast.podcast_id, 50),
                        ]);

                        if (rssRes.status === "rejected") {
                            console.warn(
                                `RSS feed load failed for ${podcast.podcast_id} (${podcast.rss_url}):`,
                                rssRes.reason
                            );
                            warnings.push(`Could not load RSS feed for ${podcast.title}`);
                            return [];
                        }

                        const records =
                            recordsRes.status === "fulfilled" ? recordsRes.value : [];
                        const recordByRawGuid = new Map<string, typeof records[number]>();
                        const recordById = new Map<string, typeof records[number]>();
                        for (const rec of records) {
                            recordByRawGuid.set(rec.raw_guid, rec);
                            recordById.set(rec.episode_id, rec);
                        }

                        return rssRes.value.episodes.map((ep) => {
                            const deterministicId = computeDeterministicEpisodeId(
                                podcast.podcast_id,
                                ep.raw_guid
                            );
                            const matched =
                                recordByRawGuid.get(ep.raw_guid) ??
                                recordById.get(deterministicId) ??
                                null;

                            return {
                                episode_id: matched?.episode_id ?? deterministicId,
                                raw_guid: ep.raw_guid,
                                podcast_id: podcast.podcast_id,
                                podcast_title: podcast.title,
                                podcast_image_url: podcast.image_url,
                                title: ep.title,
                                description: ep.description,
                                date_published: ep.date_published,
                                mp3_rss_link: ep.mp3_rss_link,
                                record: matched,
                            };
                        });
                    })
                );

                const deduped = new Map<string, (typeof perShowLists)[number][number]>();
                for (const list of perShowLists) {
                    for (const item of list) {
                        if (!deduped.has(item.episode_id)) {
                            deduped.set(item.episode_id, item);
                        }
                    }
                }

                const items = Array.from(deduped.values()).sort((a, b) => {
                    const aTime = Date.parse(a.date_published);
                    const bTime = Date.parse(b.date_published);
                    return (
                        (Number.isNaN(bTime) ? 0 : bTime) -
                        (Number.isNaN(aTime) ? 0 : aTime)
                    );
                });

                return jsonResponse(200, { subscriptions, items, warnings });
            } catch (error) {
                console.error("Error loading combined feed:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const GetMyFeedHandler: apiCallHandler = createGetMyFeedHandler();
