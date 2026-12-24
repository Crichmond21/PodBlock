import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";

export interface QuotaCheckResult {
    allowed: boolean;
    limit: number;
}

let defaultRateLimitClient: DynamoDBClient | null = null;
function getRateLimitClient(): DynamoDBClient {
    if (!defaultRateLimitClient) {
        defaultRateLimitClient = new DynamoDBClient({});
    }
    return defaultRateLimitClient;
}

export function getDailyProcessingLimit(): number {
    const parsed = Number(process.env.MAX_NEW_JOBS_PER_USER_PER_DAY || "20");
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
}

/**
 * Enforces a per-user daily cap on new episode processing jobs using an atomic
 * conditional DynamoDB counter with a 48-hour TTL.
 */
export async function consumeDailyProcessingQuota(
    userId: string,
    options: {
        dailyLimit?: number;
        tableName?: string;
        now?: Date;
        client?: DynamoDBClient;
    } = {}
): Promise<QuotaCheckResult> {
    const dailyLimit = options.dailyLimit ?? getDailyProcessingLimit();
    const tableName =
        options.tableName ??
        process.env.RATE_LIMITS_TABLE_NAME ??
        "PodBlock-RateLimits";
    const now = options.now ?? new Date();
    const client = options.client ?? getRateLimitClient();

    const dateKey = now.toISOString().slice(0, 10); // YYYY-MM-DD UTC
    const limitKey = `${userId}#${dateKey}`;
    const ttlEpoch = Math.floor(now.getTime() / 1000) + 48 * 3600;

    try {
        await client.send(
            new UpdateItemCommand({
                TableName: tableName,
                Key: marshall({ limit_key: limitKey }),
                UpdateExpression: "ADD #count :one SET #ttl = if_not_exists(#ttl, :ttl)",
                ConditionExpression:
                    "attribute_not_exists(#count) OR #count < :limit",
                ExpressionAttributeNames: {
                    "#count": "request_count",
                    "#ttl": "ttl",
                },
                ExpressionAttributeValues: {
                    ":one": { N: "1" },
                    ":ttl": { N: String(ttlEpoch) },
                    ":limit": { N: String(dailyLimit) },
                },
            })
        );
        return { allowed: true, limit: dailyLimit };
    } catch (error: any) {
        if (error?.name === "ConditionalCheckFailedException") {
            return { allowed: false, limit: dailyLimit };
        }
        throw error;
    }
}
