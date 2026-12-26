import {
    AdminCreateUserCommand,
    AdminDisableUserCommand,
    AdminEnableUserCommand,
    AdminGetUserCommand,
    AdminSetUserPasswordCommand,
    AttributeType,
    CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { randomBytes } from "crypto";
import { z } from "zod";
import { AdFlagSchema, Episode } from "../types/episode";
import {
    SavedPodcastSchema,
    UserProfileSchema,
    UserRoleSchema,
} from "../types/user";
import { getUsersTableName } from "../utils/authMiddleware";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { getDailyProcessingLimit } from "../utils/rateLimiter";
import { isEpisodeInProgressStale } from "./episodes.handler";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
} from "../utils/restHandler";
import {
    IN_PROGRESS_STATUSES,
    transactionStatus,
} from "../utils/transactionHandler";
import { getDailyQuotaCountsForUsers } from "../utils/userUsage";

const cognitoClient = new CognitoIdentityProviderClient({});
const sesClient = new SESv2Client({});
const usersDb = new DynamoDBHandler(UserProfileSchema, getUsersTableName());
const userPodcastsAdminDb = new DynamoDBHandler(
    SavedPodcastSchema,
    process.env.USER_PODCASTS_TABLE_NAME || "PodBlock-UserPodcasts"
);
const episodeAdminDb = new DynamoDBHandler(
    Episode,
    process.env.EPISODE_TABLE_NAME || "PodBlock-Episode"
);

const InviteUserSchema = z.object({
    email: z.string().email(),
    role: UserRoleSchema.default("user"),
});

function extractSub(
    attributes: AttributeType[] | undefined,
    fallbackUsername?: string
): string | undefined {
    return (
        attributes?.find((a) => a.Name === "sub")?.Value ?? fallbackUsername
    );
}

function generatePermanentRandomPassword(): string {
    // Satisfies uppercase, lowercase, digit, symbol, and >= 24 chars
    return `Pb1!${randomBytes(24).toString("base64url")}`;
}

export const ListUsersAdminHandler: apiCallHandler = {
    path: "/admin/users",
    method: "GET",
    requireAdmin: true,
    handle: async (ctx: ApiRequestContext) => {
        try {
            const statusFilter = ctx.queryParams?.status;
            const users = await usersDb.scanAll(
                statusFilter
                    ? {
                          filterExpression: "#st = :st",
                          expressionAttributeNames: { "#st": "status" },
                          expressionAttributeValues: { ":st": statusFilter },
                      }
                    : undefined
            );
            return jsonResponse(200, { items: users });
        } catch (error) {
            console.error("Error listing users:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export interface InviteUserAdminDeps {
    cognito?: Pick<CognitoIdentityProviderClient, "send">;
    ses?: Pick<SESv2Client, "send">;
    usersDb?: Pick<DynamoDBHandler<typeof UserProfileSchema>, "read" | "write">;
    userPoolId?: string;
    fromEmail?: string;
    appUrl?: string;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

async function sendInviteEmail(
    ses: Pick<SESv2Client, "send">,
    fromEmail: string,
    toEmail: string,
    appUrl: string
): Promise<{ sent: boolean; error?: string }> {
    const cleanAppUrl = appUrl.replace(/\/+$/, "");
    const safeEmailHtml = escapeHtml(toEmail);
    const safeAppUrlHtml = escapeHtml(cleanAppUrl);
    const subject = "You're invited to PodBlock";
    const textBody = [
        "You've been invited to PodBlock (ad-free podcasts).",
        "",
        `Sign in at: ${cleanAppUrl}`,
        `Use your email address (${toEmail}) to receive a one-time login code — no password required.`,
    ].join("\n");
    const htmlBody = [
        "<p>You've been invited to <strong>PodBlock</strong> (ad-free podcasts).</p>",
        `<p><a href="${safeAppUrlHtml}">Open PodBlock</a> and sign in with <strong>${safeEmailHtml}</strong> to receive a one-time login code &mdash; no password required.</p>`,
    ].join("");

    try {
        await ses.send(
            new SendEmailCommand({
                FromEmailAddress: fromEmail,
                Destination: {
                    ToAddresses: [toEmail],
                },
                Content: {
                    Simple: {
                        Subject: { Data: subject, Charset: "UTF-8" },
                        Body: {
                            Text: { Data: textBody, Charset: "UTF-8" },
                            Html: { Data: htmlBody, Charset: "UTF-8" },
                        },
                    },
                },
            })
        );
        return { sent: true };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`Invite email failed for ${toEmail}:`, message);
        return { sent: false, error: message };
    }
}

export function createInviteUserAdminHandler(
    deps: InviteUserAdminDeps = {}
): apiCallHandler {
    const cognito = deps.cognito ?? cognitoClient;
    const ses = deps.ses ?? sesClient;
    const db = deps.usersDb ?? usersDb;

    return {
        path: "/admin/users",
        method: "POST",
        requireAdmin: true,
        handle: async (ctx: ApiRequestContext) => {
            try {
                const parsed = InviteUserSchema.safeParse(ctx.body);
                if (!parsed.success) {
                    return jsonResponse(400, {
                        message: "Invalid invite request",
                        errors: parsed.error.issues,
                    });
                }

                const userPoolId =
                    deps.userPoolId ?? process.env.COGNITO_USER_POOL_ID;
                if (!userPoolId) {
                    throw new Error(
                        "COGNITO_USER_POOL_ID environment variable not set"
                    );
                }

                const email = parsed.data.email.trim().toLowerCase();
                let userSub: string | undefined;

                try {
                    const created = await cognito.send(
                        new AdminCreateUserCommand({
                            UserPoolId: userPoolId,
                            Username: email,
                            UserAttributes: [
                                { Name: "email", Value: email },
                                { Name: "email_verified", Value: "true" },
                            ],
                            MessageAction: "SUPPRESS",
                        })
                    );
                    userSub = extractSub(
                        created.User?.Attributes,
                        created.User?.Username
                    );

                    // Move user out of FORCE_CHANGE_PASSWORD so passwordless EMAIL_OTP works immediately
                    await cognito.send(
                        new AdminSetUserPasswordCommand({
                            UserPoolId: userPoolId,
                            Username: email,
                            Password: generatePermanentRandomPassword(),
                            Permanent: true,
                        })
                    );
                } catch (err: any) {
                    if (err?.name !== "UsernameExistsException") {
                        throw err;
                    }
                    const existingCognito = await cognito.send(
                        new AdminGetUserCommand({
                            UserPoolId: userPoolId,
                            Username: email,
                        })
                    );
                    userSub = extractSub(
                        existingCognito.UserAttributes,
                        existingCognito.Username
                    );
                    await cognito.send(
                        new AdminEnableUserCommand({
                            UserPoolId: userPoolId,
                            Username: email,
                        })
                    );
                }

                if (!userSub) {
                    throw new Error(
                        "Could not resolve Cognito sub for invited user"
                    );
                }

                const existingProfile = await db.read({ user_id: userSub });
                const now = new Date().toISOString();
                const profile = {
                    ...existingProfile,
                    user_id: userSub,
                    email,
                    role: parsed.data.role,
                    status: "approved" as const,
                    invited_by: ctx.auth!.user_id,
                    created_at: existingProfile?.created_at ?? now,
                    updated_at: now,
                };

                await db.write(profile);

                const fromEmail =
                    deps.fromEmail ??
                    process.env.SES_FROM_EMAIL?.trim() ??
                    "";
                const appUrl =
                    deps.appUrl ??
                    process.env.APP_URL?.trim() ??
                    "https://podblock.carterrichmond.com";

                let inviteEmailSent = false;
                let inviteEmailError: string | undefined;
                if (fromEmail) {
                    const emailRes = await sendInviteEmail(
                        ses,
                        fromEmail,
                        email,
                        appUrl
                    );
                    inviteEmailSent = emailRes.sent;
                    inviteEmailError = emailRes.error;
                } else {
                    inviteEmailError = "SES_FROM_EMAIL is not configured";
                }

                return jsonResponse(201, {
                    user: profile,
                    invite_email_sent: inviteEmailSent,
                    ...(inviteEmailError
                        ? { invite_email_error: inviteEmailError }
                        : {}),
                });
            } catch (error) {
                console.error("Error inviting user:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const InviteUserAdminHandler: apiCallHandler =
    createInviteUserAdminHandler();

export const ApproveUserAdminHandler: apiCallHandler = {
    path: "/admin/users/{userId}/approve",
    method: "POST",
    requireAdmin: true,
    handle: async (ctx: ApiRequestContext) => {
        try {
            const userId = ctx.pathParams.userId;
            if (!userId) {
                return jsonResponse(400, { message: "Missing userId path parameter" });
            }

            const profile = await usersDb.read({ user_id: userId });
            if (!profile) {
                return jsonResponse(404, { message: "User not found" });
            }

            const userPoolId = process.env.COGNITO_USER_POOL_ID;
            if (userPoolId) {
                await cognitoClient.send(
                    new AdminEnableUserCommand({
                        UserPoolId: userPoolId,
                        Username: profile.email,
                    })
                );
            }

            const now = new Date().toISOString();
            await usersDb.updateFields(
                { user_id: userId },
                { status: "approved", updated_at: now }
            );

            return jsonResponse(200, {
                user: { ...profile, status: "approved", updated_at: now },
            });
        } catch (error) {
            console.error("Error approving user:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

export const RevokeUserAdminHandler: apiCallHandler = {
    path: "/admin/users/{userId}/revoke",
    method: "POST",
    requireAdmin: true,
    handle: async (ctx: ApiRequestContext) => {
        try {
            const userId = ctx.pathParams.userId;
            if (!userId) {
                return jsonResponse(400, { message: "Missing userId path parameter" });
            }
            if (userId === ctx.auth!.user_id) {
                return jsonResponse(400, {
                    message: "Cannot revoke your own superuser account",
                });
            }

            const profile = await usersDb.read({ user_id: userId });
            if (!profile) {
                return jsonResponse(404, { message: "User not found" });
            }

            const userPoolId = process.env.COGNITO_USER_POOL_ID;
            if (userPoolId) {
                await cognitoClient.send(
                    new AdminDisableUserCommand({
                        UserPoolId: userPoolId,
                        Username: profile.email,
                    })
                );
            }

            const now = new Date().toISOString();
            await usersDb.updateFields(
                { user_id: userId },
                { status: "revoked", updated_at: now }
            );

            return jsonResponse(200, {
                user: { ...profile, status: "revoked", updated_at: now },
            });
        } catch (error) {
            console.error("Error revoking user:", error);
            return jsonResponse(500, { message: "Internal Server Error" });
        }
    },
};

const FlaggedEpisodeProjectionSchema = z.object({
    episode_guid: z.string().min(1),
    podcast_id: z.string().min(1),
    podcast_title: z.string().optional(),
    title: z.string(),
    ad_extraction_model: z.string().optional(),
    updated_at: z.string().optional(),
    ad_flags: z.array(AdFlagSchema).optional(),
});

export function createListFlagsAdminHandler(
    db: Pick<DynamoDBHandler<typeof Episode>, "scanAll"> = episodeAdminDb
): apiCallHandler {
    return {
        path: "/admin/flags",
        method: "GET",
        requireAdmin: true,
        handle: async () => {
            try {
                const flaggedEpisodes = await db.scanAll({
                    filterExpression: "attribute_exists(ad_flags) AND size(ad_flags) > :zero",
                    expressionAttributeValues: { ":zero": 0 },
                    projectionExpression:
                        "episode_guid, podcast_id, podcast_title, title, ad_extraction_model, updated_at, ad_flags",
                    itemSchema: FlaggedEpisodeProjectionSchema,
                });

                const items = flaggedEpisodes
                    .filter((ep) => (ep.ad_flags?.length ?? 0) > 0)
                    .map((ep) => {
                        const flags = [...(ep.ad_flags ?? [])].sort((a, b) =>
                            b.created_at.localeCompare(a.created_at)
                        );
                        return {
                            episode_id: ep.episode_guid,
                            podcast_id: ep.podcast_id,
                            podcast_title: ep.podcast_title ?? ep.podcast_id,
                            title: ep.title,
                            ad_extraction_model: ep.ad_extraction_model ?? null,
                            latest_flagged_at: flags[0]?.created_at ?? ep.updated_at ?? "",
                            flags,
                        };
                    })
                    .sort((a, b) =>
                        b.latest_flagged_at.localeCompare(a.latest_flagged_at)
                    );

                return jsonResponse(200, { items });
            } catch (error) {
                console.error("Error listing ad flags:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const ListFlagsAdminHandler: apiCallHandler = createListFlagsAdminHandler();

export function createResolveFlagAdminHandler(
    db: Pick<DynamoDBHandler<typeof Episode>, "read" | "updateFields"> = episodeAdminDb
): apiCallHandler {
    return {
        path: "/admin/episodes/{episodeId}/flags/{flagId}",
        method: "DELETE",
        requireAdmin: true,
        handle: async (ctx: ApiRequestContext) => {
            try {
                const episodeId = ctx.pathParams.episodeId;
                const flagId = ctx.pathParams.flagId;
                if (!episodeId || !flagId) {
                    return jsonResponse(400, { message: "Missing episodeId or flagId" });
                }

                const episode = await db.read({ episode_guid: episodeId });
                if (!episode) {
                    return jsonResponse(404, { message: "Episode not found" });
                }

                const currentFlags = episode.ad_flags ?? [];
                const nextFlags =
                    flagId === "all"
                        ? []
                        : currentFlags.filter((f) => f.flag_id !== flagId);
                const now = new Date().toISOString();

                if (nextFlags.length === 0) {
                    await db.updateFields(
                        { episode_guid: episodeId },
                        { updated_at: now },
                        ["ad_flags"]
                    );
                } else {
                    await db.updateFields(
                        { episode_guid: episodeId },
                        { ad_flags: nextFlags, updated_at: now }
                    );
                }

                return jsonResponse(200, {
                    episode_id: episodeId,
                    remaining_flags: nextFlags,
                });
            } catch (error) {
                console.error("Error resolving ad flag:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const ResolveFlagAdminHandler: apiCallHandler = createResolveFlagAdminHandler();

const SavedPodcastUsageProjectionSchema = z.object({
    user_id: z.string().min(1),
});

const EpisodeUsageProjectionSchema = z
    .object({
        episode_guid: z.string().min(1),
        extraction_status: Episode.shape.extraction_status.catch(
            transactionStatus.NotStarted
        ),
        ads_removed_seconds: z.number().nonnegative().nullish(),
        clean_audio_duration_seconds: z.number().nonnegative().nullish(),
        ad_extraction_usage: z
            .object({
                inputTokens: z.number().nonnegative().optional(),
                outputTokens: z.number().nonnegative().optional(),
            })
            .nullish(),
        requested_by_user_id: z.string().min(1).nullish(),
        ad_flags: z.array(AdFlagSchema).nullish(),
        created_at: z.string().nullish(),
        updated_at: z.string().nullish(),
        ad_removal_completed_at: z.string().nullish(),
    })
    .passthrough();

function pickLatestIsoTimestamp(
    ...candidates: Array<string | undefined | null>
): string | null {
    let bestIso: string | null = null;
    let bestMs = -Infinity;
    for (const candidate of candidates) {
        if (!candidate) continue;
        const ms = Date.parse(candidate);
        if (!Number.isNaN(ms) && ms > bestMs) {
            bestMs = ms;
            bestIso = candidate;
        }
    }
    return bestIso;
}

export interface AdminUsageDeps {
    usersDb?: Pick<DynamoDBHandler<typeof UserProfileSchema>, "scanAll">;
    userPodcastsDb?: Pick<DynamoDBHandler<typeof SavedPodcastSchema>, "scanAll">;
    episodeDb?: Pick<DynamoDBHandler<typeof Episode>, "scanAll">;
    getDailyQuotaCounts?: (
        userIds: string[],
        now: Date
    ) => Promise<Map<string, number>>;
    dailyLimit?: number;
    now?: () => Date;
}

export function createGetUsageAdminHandler(
    deps: AdminUsageDeps = {}
): apiCallHandler {
    const users = deps.usersDb ?? usersDb;
    const podcasts = deps.userPodcastsDb ?? userPodcastsAdminDb;
    const episodes = deps.episodeDb ?? episodeAdminDb;
    const getDailyQuotaCounts =
        deps.getDailyQuotaCounts ??
        ((userIds: string[], now: Date) =>
            getDailyQuotaCountsForUsers(userIds, { now }));
    const nowFn = deps.now ?? (() => new Date());

    return {
        path: "/admin/usage",
        method: "GET",
        requireAdmin: true,
        handle: async (ctx: ApiRequestContext) => {
            try {
                const now = nowFn();
                const nowMs = now.getTime();
                const nowIso = now.toISOString();
                const dailyLimit = deps.dailyLimit ?? getDailyProcessingLimit();
                const quotaResetsAt = new Date(
                    Date.UTC(
                        now.getUTCFullYear(),
                        now.getUTCMonth(),
                        now.getUTCDate() + 1
                    )
                ).toISOString();

                const [userRows, subscriptionRows, episodeRows] =
                    await Promise.all([
                        users.scanAll(),
                        podcasts.scanAll({
                            projectionExpression: "user_id",
                            itemSchema: SavedPodcastUsageProjectionSchema,
                        }),
                        episodes.scanAll({
                            projectionExpression:
                                "episode_guid, extraction_status, ads_removed_seconds, clean_audio_duration_seconds, ad_extraction_usage, requested_by_user_id, ad_flags, created_at, updated_at, ad_removal_completed_at",
                            itemSchema: EpisodeUsageProjectionSchema,
                        }),
                    ]);

                const quotaCounts = await getDailyQuotaCounts(
                    userRows.map((u) => u.user_id),
                    now
                );

                const subsByUser = new Map<string, number>();
                for (const sub of subscriptionRows) {
                    subsByUser.set(
                        sub.user_id,
                        (subsByUser.get(sub.user_id) ?? 0) + 1
                    );
                }

                const dayCutoffMs = nowMs - 24 * 3600 * 1000;
                const weekCutoffMs = nowMs - 7 * 24 * 3600 * 1000;

                const flagsByUser = new Map<string, number>();
                const requestedEpisodesByUser = new Map<string, number>();
                let totalEpisodesCompleted = 0;
                let totalEpisodesInProgress = 0;
                let totalEpisodesStale = 0;
                let totalEpisodesFailed = 0;
                let episodesCompleted24h = 0;
                let episodesFailed24h = 0;
                let totalAdsRemovedSeconds = 0;
                let totalCleanAudioSeconds = 0;
                let totalOpenFlags = 0;
                let totalLlmInputTokens = 0;
                let totalLlmOutputTokens = 0;

                for (const ep of episodeRows) {
                    if (ep.extraction_status === transactionStatus.Completed) {
                        totalEpisodesCompleted += 1;
                        const completedTs = pickLatestIsoTimestamp(
                            ep.ad_removal_completed_at,
                            ep.updated_at
                        );
                        if (completedTs && Date.parse(completedTs) >= dayCutoffMs) {
                            episodesCompleted24h += 1;
                        }
                    } else if (IN_PROGRESS_STATUSES.has(ep.extraction_status)) {
                        if (
                            isEpisodeInProgressStale(
                                {
                                    extraction_status: ep.extraction_status,
                                    created_at: ep.created_at ?? undefined,
                                    updated_at: ep.updated_at ?? undefined,
                                },
                                nowMs
                            )
                        ) {
                            totalEpisodesStale += 1;
                        } else {
                            totalEpisodesInProgress += 1;
                        }
                    } else if (ep.extraction_status === transactionStatus.Error) {
                        totalEpisodesFailed += 1;
                        const failedTs = pickLatestIsoTimestamp(
                            ep.updated_at,
                            ep.created_at
                        );
                        if (failedTs && Date.parse(failedTs) >= dayCutoffMs) {
                            episodesFailed24h += 1;
                        }
                    }

                    if (
                        typeof ep.ads_removed_seconds === "number" &&
                        Number.isFinite(ep.ads_removed_seconds)
                    ) {
                        totalAdsRemovedSeconds += ep.ads_removed_seconds;
                    }
                    if (
                        typeof ep.clean_audio_duration_seconds === "number" &&
                        Number.isFinite(ep.clean_audio_duration_seconds)
                    ) {
                        totalCleanAudioSeconds += ep.clean_audio_duration_seconds;
                    }
                    if (ep.ad_extraction_usage) {
                        if (
                            typeof ep.ad_extraction_usage.inputTokens === "number" &&
                            Number.isFinite(ep.ad_extraction_usage.inputTokens)
                        ) {
                            totalLlmInputTokens += ep.ad_extraction_usage.inputTokens;
                        }
                        if (
                            typeof ep.ad_extraction_usage.outputTokens === "number" &&
                            Number.isFinite(ep.ad_extraction_usage.outputTokens)
                        ) {
                            totalLlmOutputTokens += ep.ad_extraction_usage.outputTokens;
                        }
                    }
                    if (ep.requested_by_user_id) {
                        requestedEpisodesByUser.set(
                            ep.requested_by_user_id,
                            (requestedEpisodesByUser.get(
                                ep.requested_by_user_id
                            ) ?? 0) + 1
                        );
                    }
                    for (const flag of ep.ad_flags ?? []) {
                        totalOpenFlags += 1;
                        flagsByUser.set(
                            flag.user_id,
                            (flagsByUser.get(flag.user_id) ?? 0) + 1
                        );
                    }
                }

                let approvedUsers = 0;
                let revokedUsers = 0;
                let activeLast24h = 0;
                let activeLast7d = 0;
                let jobsTodayTotal = 0;

                const viewerUserId = ctx?.auth?.user_id;

                const userUsage = userRows
                    .map((user) => {
                        const isApproved = user.status === "approved";
                        if (isApproved) approvedUsers += 1;
                        else revokedUsers += 1;

                        const lastActiveAt = pickLatestIsoTimestamp(
                            user.last_active_at,
                            user.last_processed_at,
                            user.last_played_at,
                            isApproved && viewerUserId === user.user_id
                                ? nowIso
                                : undefined
                        );
                        if (isApproved && lastActiveAt) {
                            const activeMs = Date.parse(lastActiveAt);
                            if (!Number.isNaN(activeMs)) {
                                if (activeMs >= dayCutoffMs) activeLast24h += 1;
                                if (activeMs >= weekCutoffMs) activeLast7d += 1;
                            }
                        }

                        const jobsToday = quotaCounts.get(user.user_id) ?? 0;
                        jobsTodayTotal += jobsToday;

                        const episodesProcessedCount = Math.max(
                            user.episodes_processed_count ?? 0,
                            requestedEpisodesByUser.get(user.user_id) ?? 0
                        );

                        return {
                            user_id: user.user_id,
                            email: user.email,
                            role: user.role,
                            status: user.status,
                            created_at: user.created_at,
                            last_active_at: lastActiveAt,
                            last_processed_at: user.last_processed_at ?? null,
                            last_played_at: user.last_played_at ?? null,
                            jobs_today: jobsToday,
                            daily_job_limit: dailyLimit,
                            episodes_processed_count: episodesProcessedCount,
                            audio_plays_count: user.audio_plays_count ?? 0,
                            subscription_count: subsByUser.get(user.user_id) ?? 0,
                            flags_submitted_count:
                                flagsByUser.get(user.user_id) ?? 0,
                        };
                    })
                    .sort((a, b) => {
                        const aMs = a.last_active_at
                            ? Date.parse(a.last_active_at)
                            : -Infinity;
                        const bMs = b.last_active_at
                            ? Date.parse(b.last_active_at)
                            : -Infinity;
                        if (bMs !== aMs) return bMs - aMs;
                        return a.email.localeCompare(b.email);
                    });

                return jsonResponse(200, {
                    generated_at: nowIso,
                    daily_job_limit: dailyLimit,
                    quota_resets_at: quotaResetsAt,
                    summary: {
                        total_users: userRows.length,
                        approved_users: approvedUsers,
                        revoked_users: revokedUsers,
                        active_last_24h: activeLast24h,
                        active_last_7d: activeLast7d,
                        jobs_today: jobsTodayTotal,
                        total_episodes_processed: episodeRows.length,
                        total_episodes_completed: totalEpisodesCompleted,
                        total_episodes_in_progress: totalEpisodesInProgress,
                        total_episodes_stale: totalEpisodesStale,
                        total_episodes_failed: totalEpisodesFailed,
                        episodes_completed_24h: episodesCompleted24h,
                        episodes_failed_24h: episodesFailed24h,
                        total_ads_removed_seconds: Math.round(
                            totalAdsRemovedSeconds
                        ),
                        total_clean_audio_seconds: Math.round(
                            totalCleanAudioSeconds
                        ),
                        total_subscriptions: subscriptionRows.length,
                        total_open_flags: totalOpenFlags,
                        total_llm_input_tokens: totalLlmInputTokens,
                        total_llm_output_tokens: totalLlmOutputTokens,
                    },
                    users: userUsage,
                });
            } catch (error) {
                console.error("Error computing admin usage metrics:", error);
                return jsonResponse(500, { message: "Internal Server Error" });
            }
        },
    };
}

export const GetUsageAdminHandler: apiCallHandler = createGetUsageAdminHandler();
