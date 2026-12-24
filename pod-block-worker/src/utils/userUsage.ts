import {
    BatchGetItemCommand,
    BatchGetItemCommandInput,
    BatchGetItemCommandOutput,
    DynamoDBClient,
    UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { UserProfileSchema } from "../types/user";
import { DynamoDBHandler } from "./dynamoDBHandler";

export const ACTIVITY_THROTTLE_MS = 5 * 60 * 1000;

function getUsersTable(): string {
    return process.env.USERS_TABLE_NAME || "PodBlock-Users";
}

let defaultDdbClient: DynamoDBClient | null = null;
function getDdbClient(): DynamoDBClient {
    if (!defaultDdbClient) {
        defaultDdbClient = new DynamoDBClient({});
    }
    return defaultDdbClient;
}

export function isUserActivityStale(
    lastActiveAt: string | undefined,
    nowMs: number = Date.now()
): boolean {
    if (!lastActiveAt) return true;
    const prevMs = Date.parse(lastActiveAt);
    if (Number.isNaN(prevMs)) return true;
    return nowMs - prevMs >= ACTIVITY_THROTTLE_MS;
}

/**
 * Best-effort throttled update of `last_active_at` on `PodBlock-Users`.
 * Never throws so authentication is never disrupted by telemetry writes.
 */
export async function recordUserActivity(
    userId: string,
    existingLastActiveAt?: string,
    options: {
        now?: Date;
        usersDb?: Pick<DynamoDBHandler<typeof UserProfileSchema>, "updateFields">;
    } = {}
): Promise<void> {
    const now = options.now ?? new Date();
    if (!isUserActivityStale(existingLastActiveAt, now.getTime())) {
        return;
    }
    if (!options.usersDb) {
        return;
    }

    try {
        await options.usersDb.updateFields(
            { user_id: userId },
            { last_active_at: now.toISOString() }
        );
    } catch (error) {
        console.warn(`Failed to update last_active_at for user ${userId}:`, error);
    }
}

export type UsageMetric = "process" | "play";

/**
 * Atomically increments a per-user usage counter on `PodBlock-Users`
 * (`episodes_processed_count` or `audio_plays_count`) and updates its timestamp.
 * Best-effort: swallows errors so user requests never fail due to telemetry.
 */
export async function incrementUserUsageCounter(
    userId: string,
    metric: UsageMetric,
    options: {
        now?: Date;
        tableName?: string;
        client?: Pick<DynamoDBClient, "send">;
    } = {}
): Promise<void> {
    const nowIso = (options.now ?? new Date()).toISOString();
    const tableName = options.tableName ?? getUsersTable();
    const client = options.client ?? getDdbClient();

    const countAttr =
        metric === "process" ? "episodes_processed_count" : "audio_plays_count";
    const tsAttr = metric === "process" ? "last_processed_at" : "last_played_at";

    try {
        await client.send(
            new UpdateItemCommand({
                TableName: tableName,
                Key: marshall({ user_id: userId }),
                UpdateExpression: "ADD #cnt :one SET #ts = :now, #active = :now",
                ConditionExpression: "attribute_exists(user_id)",
                ExpressionAttributeNames: {
                    "#cnt": countAttr,
                    "#ts": tsAttr,
                    "#active": "last_active_at",
                },
                ExpressionAttributeValues: {
                    ":one": { N: "1" },
                    ":now": { S: nowIso },
                },
            })
        );
    } catch (error: any) {
        if (error?.name === "ConditionalCheckFailedException") {
            return;
        }
        console.warn(`Failed to increment ${metric} usage for ${userId}:`, error);
    }
}

/**
 * Reads today's (UTC) job counts from `PodBlock-RateLimits` for the given users.
 */
export async function getDailyQuotaCountsForUsers(
    userIds: string[],
    options: {
        now?: Date;
        tableName?: string;
        client?: Pick<DynamoDBClient, "send">;
    } = {}
): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (userIds.length === 0) return counts;

    const now = options.now ?? new Date();
    const dateKey = now.toISOString().slice(0, 10);
    const tableName =
        options.tableName ??
        process.env.RATE_LIMITS_TABLE_NAME ??
        "PodBlock-RateLimits";
    const client = options.client ?? getDdbClient();

    const suffix = `#${dateKey}`;
    const uniqueIds = Array.from(new Set(userIds));

    for (let i = 0; i < uniqueIds.length; i += 100) {
        const batchIds = uniqueIds.slice(i, i + 100);
        let requestItems: BatchGetItemCommandInput["RequestItems"] | undefined = {
            [tableName]: {
                Keys: batchIds.map((uid) =>
                    marshall({ limit_key: `${uid}${suffix}` })
                ),
            },
        };

        for (let attempt = 0; attempt < 3 && requestItems && Object.keys(requestItems).length > 0; attempt++) {
            const response: BatchGetItemCommandOutput = await client.send(
                new BatchGetItemCommand({ RequestItems: requestItems })
            );
            const rows = response.Responses?.[tableName] ?? [];
            for (const row of rows) {
                const item = unmarshall(row);
                const limitKey = typeof item.limit_key === "string" ? item.limit_key : "";
                if (limitKey.endsWith(suffix)) {
                    const userId = limitKey.slice(0, -suffix.length);
                    const count =
                        typeof item.request_count === "number" &&
                        Number.isFinite(item.request_count)
                            ? item.request_count
                            : 0;
                    counts.set(userId, count);
                }
            }
            requestItems =
                response.UnprocessedKeys &&
                Object.keys(response.UnprocessedKeys).length > 0
                    ? response.UnprocessedKeys
                    : undefined;
            if (requestItems && attempt < 2) {
                const backoffMs = 50 * (attempt + 1) + Math.floor(Math.random() * 25);
                await new Promise((resolve) => setTimeout(resolve, backoffMs));
            }
        }

        if (requestItems && Object.keys(requestItems).length > 0) {
            console.warn(
                `UnprocessedKeys remained when fetching daily quota counts for ${tableName}`
            );
        }
    }

    return counts;
}
