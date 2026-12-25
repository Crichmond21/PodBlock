import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "crypto";
import { z } from "zod";
import { AdFlag, AdFlagIssueTypeSchema, AdInterval, Episode } from "../types/episode";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { computeDeterministicEpisodeId } from "../utils/episodeId";
import { consumeDailyProcessingQuota } from "../utils/rateLimiter";
import { incrementUserUsageCounter } from "../utils/userUsage";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
    parseLimit,
} from "../utils/restHandler";
import {
    IN_PROGRESS_STATUS_LIST,
    IN_PROGRESS_STATUSES,
    transactionStatus,
} from "../utils/transactionHandler";
import { assertSafeExternalUrl } from "../utils/urlValidator";

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});
const EPISODE_TABLE = process.env.EPISODE_TABLE_NAME || "PodBlock-Episode";
const ASSETS_BUCKET =
    process.env.ASSETS_BUCKET_NAME || "pod-block-transcription-assets";
const episodeDb = new DynamoDBHandler(Episode, EPISODE_TABLE);

export const STALE_IN_PROGRESS_MS = 30 * 60 * 1000;

export function isEpisodeInProgressStale(
    episode: Pick<z.infer<typeof Episode>, "extraction_status" | "updated_at" | "created_at">,
    nowMs: number = Date.now()
): boolean {
    if (!IN_PROGRESS_STATUSES.has(episode.extraction_status)) {
        return false;
    }
    const ts = Date.parse(episode.updated_at ?? episode.created_at ?? "");
    if (Number.isNaN(ts)) {
        return true;
    }
    return nowMs - ts >= STALE_IN_PROGRESS_MS;
}

const ProcessEpisodeRequestSchema = z.object({
    podcast_id: z.string().min(1),
    podcast_title: z.string().optional(),
    raw_guid: z.string().min(1),
    title: z.string().min(1),
    description: z.string().default(""),
    date_published: z
        .union([z.string(), z.date()])
        .refine((val) => !Number.isNaN(new Date(val).getTime()), {
            message: "Invalid date_published value",
        })
        .transform((val) => new Date(val).toISOString()),
    mp3_rss_link: z.url(),
});

export function toEpisodeSummary(episode: z.infer<typeof Episode>) {
    const completedChunks =
        episode.completed_chunk_indices instanceof Set
            ? episode.completed_chunk_indices.size
            : Array.isArray(episode.completed_chunk_indices)
              ? episode.completed_chunk_indices.length
              : 0;

    return {
        episode_id: episode.episode_guid,
        raw_guid: episode.raw_guid ?? episode.episode_guid,
        podcast_id: episode.podcast_id,
        title: episode.title,
        description: episode.description,
        date_published: episode.date_published,
        status: episode.extraction_status,
        chunk_count: episode.chunk_count ?? null,
        completed_chunks: completedChunks,
        clean_audio_duration_seconds:
            episode.clean_audio_duration_seconds ?? null,
        ads_removed_seconds: episode.ads_removed_seconds ?? null,
        ad_count: episode.ad_intervals ? episode.ad_intervals.length : null,
        updated_at: episode.updated_at ?? episode.ad_removal_completed_at ?? null,
        error_message:
            episode.extraction_status === transactionStatus.Error
                ? (episode.error_message ?? "Processing failed")
                : null,
    };
}

export function toEpisodeDetail(
    episode: z.infer<typeof Episode>,
    fallbackAdIntervals?: AdInterval[] | null,
    options: { includeAdminFields?: boolean; viewerUserId?: string } = {}
) {
    const adIntervals =
        episode.ad_intervals ?? fallbackAdIntervals ?? null;
    const includeAdmin = options.includeAdminFields === true;
    const rawFlags = episode.ad_flags ?? [];
    const visibleFlags = includeAdmin
        ? rawFlags
        : options.viewerUserId
          ? rawFlags.filter((f) => f.user_id === options.viewerUserId)
          : [];

    return {
        ...toEpisodeSummary(episode),
        ad_count: adIntervals ? adIntervals.length : null,
        mp3_rss_link: episode.mp3_rss_link,
        ad_intervals: adIntervals,
        kept_audio_segments: episode.kept_audio_segments ?? null,
        ad_extraction_model: includeAdmin
            ? (episode.ad_extraction_model ?? null)
            : null,
        ad_flags: visibleFlags,
        original_audio_available: Boolean(episode.path_to_s3),
    };
}

async function loadAdIntervalsFromS3(
    s3Key: string
): Promise<AdInterval[] | null> {
    try {
        const res = await s3Client.send(
            new GetObjectCommand({ Bucket: ASSETS_BUCKET, Key: s3Key })
        );
        const bodyText = await res.Body?.transformToString("utf-8");
        if (!bodyText) return null;
        const parsed = JSON.parse(bodyText);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && Array.isArray(parsed.ad_intervals)) {
            return parsed.ad_intervals;
        }
        return null;
    } catch {
        return null;
    }
}

export async function listEpisodesForPodcast(
    podcastId: string,
    limit: number = 50,
    statusFilter?: string
) {
    const result = await episodeDb.query({
        indexName: "by-podcast-date",
        keyConditionExpression: "podcast_id = :pid",
        expressionAttributeValues: {
            ":pid": podcastId,
            ...(statusFilter ? { ":st": statusFilter } : {}),
        },
        ...(statusFilter
            ? {
                  filterExpression: "extraction_status = :st",
              }
            : {}),
        scanIndexForward: false,
        limit,
    });
    return result.items.map(toEpisodeSummary);
}

export const ListPodcastEpisodesHandler: apiCallHandler = {
    path: "/podcasts/{podcastId}/episodes",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const podcastId = ctx.pathParams.podcastId;
            if (!podcastId) {
                return jsonResponse(400, { message: "Missing podcastId path parameter" });
            }

            const statusFilter = ctx.queryParams?.status;
            const limit = parseLimit(ctx.queryParams?.limit, 50, 100);
            const items = await listEpisodesForPodcast(
                podcastId,
                limit,
                statusFilter
            );

            return jsonResponse(200, { items });
        } catch (error) {
            console.error("Error listing podcast episodes:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export const GetEpisodeStatusHandler: apiCallHandler = {
    path: "/episodes/{episodeId}",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const episodeId = ctx.pathParams.episodeId;
            if (!episodeId) {
                return jsonResponse(400, { message: "Missing episodeId path parameter" });
            }

            const episode = await episodeDb.read({ episode_guid: episodeId });
            if (!episode) {
                return jsonResponse(404, { message: "Episode not found" });
            }

            let fallbackIntervals: AdInterval[] | null = null;
            if (
                episode.ad_intervals === undefined &&
                episode.ad_intervals_s3_path
            ) {
                fallbackIntervals = await loadAdIntervalsFromS3(
                    episode.ad_intervals_s3_path
                );
            }

            return jsonResponse(
                200,
                toEpisodeDetail(episode, fallbackIntervals, {
                    includeAdminFields: ctx.auth?.role === "admin",
                    viewerUserId: ctx.auth?.user_id,
                })
            );
        } catch (error) {
            console.error("Error getting episode status:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export function createProcessEpisodeHandler(deps: {
    episodeDb?: Pick<DynamoDBHandler<typeof Episode>, "read" | "write">;
    checkQuota?: typeof consumeDailyProcessingQuota;
    validateUrl?: typeof assertSafeExternalUrl;
    sendSqs?: (episode: z.infer<typeof Episode>, queueUrl: string) => Promise<void>;
    recordUsage?: (userId: string) => Promise<void>;
    nowMs?: () => number;
} = {}): apiCallHandler {
    const db = deps.episodeDb ?? episodeDb;
    const checkQuota = deps.checkQuota ?? consumeDailyProcessingQuota;
    const validateUrl = deps.validateUrl ?? assertSafeExternalUrl;
    const recordUsage =
        deps.recordUsage ??
        ((userId: string) => incrementUserUsageCounter(userId, "process"));
    const nowMsFn = deps.nowMs ?? Date.now;
    const sendSqs =
        deps.sendSqs ??
        (async (episode: z.infer<typeof Episode>, queueUrl: string) => {
            await sqsClient.send(
                new SendMessageCommand({
                    QueueUrl: queueUrl,
                    MessageBody: JSON.stringify(episode),
                    MessageAttributes: {
                        eventType: {
                            StringValue: "Podcast:Published",
                            DataType: "String",
                        },
                    },
                })
            );
        });

    return {
        path: "/episodes/process",
        method: "POST",
        handle: async (ctx: ApiRequestContext) => {
            try {
                const parsed = ProcessEpisodeRequestSchema.safeParse(ctx.body);
                if (!parsed.success) {
                    return jsonResponse(400, {
                        message: "Invalid episode processing payload",
                        errors: parsed.error.issues,
                    });
                }

                const data = parsed.data;
                const episodeId = computeDeterministicEpisodeId(
                    data.podcast_id,
                    data.raw_guid
                );

                const currentNowMs = nowMsFn();
                const existing = await db.read({ episode_guid: episodeId });
                if (existing) {
                    if (existing.extraction_status === transactionStatus.Completed) {
                        return jsonResponse(200, toEpisodeSummary(existing));
                    }
                    if (
                        IN_PROGRESS_STATUSES.has(existing.extraction_status) &&
                        !isEpisodeInProgressStale(existing, currentNowMs)
                    ) {
                        return jsonResponse(202, toEpisodeSummary(existing));
                    }
                }

                try {
                    await validateUrl(data.mp3_rss_link);
                } catch (urlError) {
                    return jsonResponse(400, {
                        message:
                            urlError instanceof Error
                                ? urlError.message
                                : "Invalid mp3_rss_link URL",
                    });
                }

                const quota = await checkQuota(ctx.auth!.user_id);
                if (!quota.allowed) {
                    return jsonResponse(429, {
                        message: `Daily processing limit (${quota.limit} new episodes/day) reached`,
                    });
                }

                const now = new Date(currentNowMs).toISOString();
                const staleCutoff = new Date(
                    currentNowMs - STALE_IN_PROGRESS_MS
                ).toISOString();
                const newEpisode: z.infer<typeof Episode> = {
                    episode_guid: episodeId,
                    raw_guid: data.raw_guid,
                    podcast_id: data.podcast_id,
                    ...(data.podcast_title ? { podcast_title: data.podcast_title } : {}),
                    ...(ctx.auth?.user_id
                        ? { requested_by_user_id: ctx.auth.user_id }
                        : {}),
                    title: data.title,
                    description: data.description,
                    date_published: data.date_published,
                    mp3_rss_link: data.mp3_rss_link,
                    extraction_status: transactionStatus.Pending,
                    ...(existing?.ad_flags?.length
                        ? { ad_flags: existing.ad_flags }
                        : {}),
                    created_at: existing?.created_at ?? now,
                    updated_at: now,
                };

                try {
                    await db.write(
                        newEpisode,
                        [
                            "attribute_not_exists(episode_guid)",
                            "extraction_status IN (:notStarted, :err, :cancelled)",
                            "(extraction_status IN (:pending, :processing, :transcribing, :succeess, :extractingAds, :adsExtracted, :removingAds) AND (attribute_not_exists(updated_at) OR updated_at <= :staleCutoff))",
                        ].join(" OR "),
                        {
                            ":notStarted": transactionStatus.NotStarted,
                            ":err": transactionStatus.Error,
                            ":cancelled": transactionStatus.Cancelled,
                            ":pending": transactionStatus.Pending,
                            ":processing": transactionStatus.Processing,
                            ":transcribing": transactionStatus.Transcribing,
                            ":succeess": transactionStatus.Succeess,
                            ":extractingAds": transactionStatus.ExtractingAds,
                            ":adsExtracted": transactionStatus.AdsExtracted,
                            ":removingAds": transactionStatus.RemovingAds,
                            ":staleCutoff": staleCutoff,
                        }
                    );
                } catch (condErr: any) {
                    if (condErr?.name === "ConditionalCheckFailedException") {
                        const raced = await db.read({ episode_guid: episodeId });
                        if (raced) {
                            const code =
                                raced.extraction_status === transactionStatus.Completed
                                    ? 200
                                    : 202;
                            return jsonResponse(code, toEpisodeSummary(raced));
                        }
                    }
                    throw condErr;
                }

                const queueUrl = process.env.QUEUE_URL;
                if (!queueUrl) {
                    throw new Error("QUEUE_URL environment variable not set");
                }

                await sendSqs(newEpisode, queueUrl);

                if (ctx.auth?.user_id) {
                    await recordUsage(ctx.auth.user_id);
                }

                return jsonResponse(202, toEpisodeSummary(newEpisode));
            } catch (error) {
                console.error("Error queuing episode for processing:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const ProcessEpisodeHandler: apiCallHandler = createProcessEpisodeHandler();

export function createGetEpisodeAudioHandler(deps: {
    episodeDb?: Pick<DynamoDBHandler<typeof Episode>, "read">;
    s3Client?: Pick<S3Client, "send">;
    signUrl?: typeof getSignedUrl;
    recordUsage?: (userId: string) => Promise<void>;
} = {}): apiCallHandler {
    const db = deps.episodeDb ?? episodeDb;
    const s3 = deps.s3Client ?? s3Client;
    const signUrl = deps.signUrl ?? getSignedUrl;
    const recordUsage =
        deps.recordUsage ??
        ((userId: string) => incrementUserUsageCounter(userId, "play"));

    return {
        path: "/episodes/{episodeId}/audio",
        method: "GET",
        handle: async (ctx: ApiRequestContext) => {
            try {
                const episodeId = ctx.pathParams.episodeId;
                if (!episodeId) {
                    return jsonResponse(400, { message: "Missing episodeId path parameter" });
                }

                const variantParam = ctx.queryParams?.variant?.trim() || "clean";
                if (variantParam !== "clean" && variantParam !== "original") {
                    return jsonResponse(400, {
                        message: "Invalid audio variant; expected clean or original",
                    });
                }

                const episode = await db.read({ episode_guid: episodeId });
                if (!episode) {
                    return jsonResponse(404, { message: "Episode not found" });
                }

                const expiresIn = 14400; // 4 hours so paused/resumed Range requests don't expire mid-episode
                const timelineFields = {
                    kept_audio_segments: episode.kept_audio_segments ?? null,
                    ...(episode.kept_audio_segments?.length
                        ? {}
                        : { ad_intervals: episode.ad_intervals ?? null }),
                };

                if (variantParam === "original") {
                    if (episode.path_to_s3) {
                        const originalKey = `${episode.path_to_s3}/audio.mp3`;
                        try {
                            await s3.send(
                                new HeadObjectCommand({
                                    Bucket: ASSETS_BUCKET,
                                    Key: originalKey,
                                })
                            );
                            const url = await signUrl(
                                s3 as any,
                                new GetObjectCommand({
                                    Bucket: ASSETS_BUCKET,
                                    Key: originalKey,
                                }),
                                { expiresIn }
                            );
                            if (ctx.auth?.user_id) {
                                await recordUsage(ctx.auth.user_id);
                            }
                            return jsonResponse(200, {
                                url,
                                expires_in: expiresIn,
                                duration_seconds: null,
                                ads_removed_seconds: null,
                                variant: "original",
                                ...timelineFields,
                            });
                        } catch (headErr: any) {
                            const statusCode = headErr?.$metadata?.httpStatusCode;
                            const isMissing =
                                headErr?.name === "NotFound" ||
                                headErr?.name === "NoSuchKey" ||
                                statusCode === 404;
                            if (!isMissing) {
                                console.warn(
                                    `[${episodeId}] HeadObject failed for ${originalKey}, falling back to mp3_rss_link:`,
                                    headErr
                                );
                            }
                        }
                    }

                    if (ctx.auth?.user_id) {
                        await recordUsage(ctx.auth.user_id);
                    }

                    return jsonResponse(200, {
                        url: episode.mp3_rss_link,
                        expires_in: 0,
                        duration_seconds: null,
                        ads_removed_seconds: null,
                        variant: "original",
                        ...timelineFields,
                    });
                }

                if (
                    episode.extraction_status !== transactionStatus.Completed ||
                    !episode.clean_audio_s3_path
                ) {
                    return jsonResponse(409, {
                        message: "Clean audio is not ready yet",
                        status: episode.extraction_status,
                    });
                }

                const url = await signUrl(
                    s3 as any,
                    new GetObjectCommand({
                        Bucket: ASSETS_BUCKET,
                        Key: episode.clean_audio_s3_path,
                    }),
                    { expiresIn }
                );

                if (ctx.auth?.user_id) {
                    await recordUsage(ctx.auth.user_id);
                }

                return jsonResponse(200, {
                    url,
                    expires_in: expiresIn,
                    duration_seconds: episode.clean_audio_duration_seconds ?? null,
                    ads_removed_seconds: episode.ads_removed_seconds ?? null,
                    variant: "clean",
                    ...timelineFields,
                });
            } catch (error) {
                console.error("Error generating pre-signed audio URL:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const GetEpisodeAudioHandler: apiCallHandler = createGetEpisodeAudioHandler();

const FlagEpisodeAdBodySchema = z.object({
    interval_index: z.number().int().nonnegative().optional(),
    start_seconds: z.number().nonnegative().optional(),
    end_seconds: z.number().positive().optional(),
    issue_type: AdFlagIssueTypeSchema.default("bad_boundaries"),
    note: z.string().trim().max(500).default(""),
});

export function createFlagEpisodeAdHandler(deps: {
    episodeDb?: Pick<DynamoDBHandler<typeof Episode>, "read" | "updateFields">;
    nowIso?: () => string;
    newFlagId?: () => string;
} = {}): apiCallHandler {
    const db = deps.episodeDb ?? episodeDb;
    const nowIso = deps.nowIso ?? (() => new Date().toISOString());
    const newFlagId = deps.newFlagId ?? (() => randomUUID().slice(0, 12));

    return {
        path: "/episodes/{episodeId}/flags",
        method: "POST",
        handle: async (ctx: ApiRequestContext) => {
            try {
                const episodeId = ctx.pathParams.episodeId;
                if (!episodeId) {
                    return jsonResponse(400, { message: "Missing episodeId path parameter" });
                }

                const parsed = FlagEpisodeAdBodySchema.safeParse(ctx.body ?? {});
                if (!parsed.success) {
                    return jsonResponse(400, {
                        message: "Invalid ad flag payload",
                        errors: parsed.error.issues,
                    });
                }

                const episode = await db.read({ episode_guid: episodeId });
                if (!episode) {
                    return jsonResponse(404, { message: "Episode not found" });
                }

                const { interval_index, issue_type, note } = parsed.data;
                const matchedInterval =
                    interval_index !== undefined && episode.ad_intervals
                        ? episode.ad_intervals[interval_index]
                        : undefined;

                const startSeconds =
                    parsed.data.start_seconds ?? matchedInterval?.startSeconds;
                const endSeconds =
                    parsed.data.end_seconds ?? matchedInterval?.endSeconds;
                const sponsor = matchedInterval?.sponsor;

                const newFlag: AdFlag = {
                    flag_id: newFlagId(),
                    user_id: ctx.auth!.user_id,
                    user_email: ctx.auth!.email,
                    ...(interval_index !== undefined ? { interval_index } : {}),
                    ...(startSeconds !== undefined ? { start_seconds: startSeconds } : {}),
                    ...(endSeconds !== undefined ? { end_seconds: endSeconds } : {}),
                    ...(sponsor ? { sponsor } : {}),
                    issue_type,
                    note,
                    created_at: nowIso(),
                };

                const nextFlags = [...(episode.ad_flags ?? []), newFlag];
                await db.updateFields(
                    { episode_guid: episodeId },
                    { ad_flags: nextFlags, updated_at: newFlag.created_at }
                );

                return jsonResponse(201, { flag: newFlag });
            } catch (error) {
                console.error("Error flagging episode ad section:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const FlagEpisodeAdHandler: apiCallHandler = createFlagEpisodeAdHandler();
