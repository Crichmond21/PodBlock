import { APIGatewayProxyEventV2 } from "aws-lambda";
import { UserProfile, UserProfileSchema } from "../types/user";
import { DynamoDBHandler } from "./dynamoDBHandler";
import { ApiResponse, jsonResponse } from "./restHandler";
import { recordUserActivity } from "./userUsage";

export interface AuthContext {
    user_id: string;
    email: string;
    role: "admin" | "user";
    status: "approved" | "revoked";
}

export function getUsersTableName(): string {
    return process.env.USERS_TABLE_NAME || "PodBlock-Users";
}

export function extractJwtClaims(
    event: APIGatewayProxyEventV2
): { sub?: string; email?: string; groups: string[] } {
    const authorizer = (event.requestContext as any)?.authorizer;
    const claims = authorizer?.jwt?.claims ?? {};
    const sub = typeof claims.sub === "string" ? claims.sub : undefined;
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : undefined;

    const rawGroups = claims["cognito:groups"];
    let groups: string[] = [];
    if (Array.isArray(rawGroups)) {
        groups = rawGroups.map(String);
    } else if (typeof rawGroups === "string") {
        // API Gateway HTTP API sometimes passes stringified array "[admin]" or comma-separated
        const trimmed = rawGroups.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            groups = trimmed
                .slice(1, -1)
                .split(/[\s,]+/)
                .map((g) => g.replace(/^"|"$/g, "").trim())
                .filter(Boolean);
        } else {
            groups = trimmed.split(",").map((g) => g.trim()).filter(Boolean);
        }
    }

    return { sub, email, groups };
}

/**
 * Verifies the caller has a valid Cognito JWT AND an active, approved user record
 * in `PodBlock-Users` (invite-only fail-closed). Auto-bootstraps the superuser
 * account when `email` matches `SUPERUSER_EMAIL` or `"admin"` is in `cognito:groups`.
 */
export async function authenticateAndAuthorize(
    event: APIGatewayProxyEventV2,
    usersDb: Pick<
        DynamoDBHandler<typeof UserProfileSchema>,
        "read" | "write"
    > &
        Partial<
            Pick<DynamoDBHandler<typeof UserProfileSchema>, "updateFields">
        > = new DynamoDBHandler(UserProfileSchema, getUsersTableName()),
    options: { now?: Date } = {}
): Promise<{
    auth?: AuthContext;
    errorResponse?: ApiResponse;
    backgroundWork?: Promise<void>;
}> {
    const { sub, email, groups } = extractJwtClaims(event);

    if (!sub) {
        return { errorResponse: jsonResponse(401, { message: "Missing authenticated user claims" }) };
    }

    let profile: UserProfile | null = await usersDb.read({ user_id: sub });

    if (!profile) {
        const superuserEmail = process.env.SUPERUSER_EMAIL?.trim().toLowerCase();
        const isSuperuser =
            (superuserEmail && email && email === superuserEmail) ||
            groups.includes("admin");

        if (!isSuperuser || !email) {
            return {
                errorResponse: jsonResponse(403, {
                    code: "INVITE_REQUIRED",
                    message: "This service is invite-only. Contact the administrator for access.",
                }),
            };
        }

        const now = (options.now ?? new Date()).toISOString();
        profile = {
            user_id: sub,
            email,
            role: "admin",
            status: "approved",
            created_at: now,
            updated_at: now,
            last_active_at: now,
        };
        await usersDb.write(profile);
        return {
            auth: {
                user_id: profile.user_id,
                email: profile.email,
                role: profile.role,
                status: profile.status,
            },
        };
    }

    if (profile.status !== "approved") {
        return {
            errorResponse: jsonResponse(403, {
                code: "ACCESS_REVOKED",
                message: "Your access to PodBlock has been revoked.",
            }),
        };
    }

    // Run throttled activity update concurrently with downstream handler work.
    const backgroundWork =
        typeof usersDb.updateFields === "function"
            ? recordUserActivity(profile.user_id, profile.last_active_at, {
                  now: options.now,
                  usersDb: { updateFields: usersDb.updateFields.bind(usersDb) },
              })
            : undefined;

    return {
        auth: {
            user_id: profile.user_id,
            email: profile.email,
            role: profile.role,
            status: profile.status,
        },
        ...(backgroundWork ? { backgroundWork } : {}),
    };
}
