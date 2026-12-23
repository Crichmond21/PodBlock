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
import { Episode } from "../types/episode";
import { UserProfileSchema, UserRoleSchema } from "../types/user";
import { getUsersTableName } from "../utils/authMiddleware";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
} from "../utils/restHandler";

const cognitoClient = new CognitoIdentityProviderClient({});
const sesClient = new SESv2Client({});
const usersDb = new DynamoDBHandler(UserProfileSchema, getUsersTableName());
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

async function sendInviteEmail(
    ses: Pick<SESv2Client, "send">,
    fromEmail: string,
    toEmail: string,
    appUrl: string
): Promise<{ sent: boolean; error?: string }> {
    const cleanAppUrl = appUrl.replace(/\/+$/, "");
    const subject = "You're invited to PodBlock";
    const textBody = [
        "You've been invited to PodBlock (ad-free podcasts).",
        "",
        `Sign in at: ${cleanAppUrl}`,
        `Use your email address (${toEmail}) to receive a one-time login code — no password required.`,
    ].join("\n");
    const htmlBody = [
        "<p>You've been invited to <strong>PodBlock</strong> (ad-free podcasts).</p>",
        `<p><a href="${cleanAppUrl}">Open PodBlock</a> and sign in with <strong>${toEmail}</strong> to receive a one-time login code &mdash; no password required.</p>`,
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
