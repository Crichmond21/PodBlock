import { z } from "zod";
import {
    SavedPodcastSchema,
    SavedPodcastSourceSchema,
} from "../types/user";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
} from "../utils/restHandler";
import { assertSafeExternalUrl } from "../utils/urlValidator";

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
            const limitParam = ctx.queryParams?.limit
                ? Number(ctx.queryParams.limit)
                : 50;
            const limit = Number.isFinite(limitParam)
                ? Math.max(1, Math.min(100, limitParam))
                : 50;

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
