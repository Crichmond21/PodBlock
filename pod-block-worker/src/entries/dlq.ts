import { SQSEvent, SQSRecord } from "aws-lambda";
import { Episode } from "../types/episode";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { transactionStatus } from "../utils/transactionHandler";

const EPISODE_TABLE = process.env.EPISODE_TABLE_NAME || "PodBlock-Episode";

export type DlqEpisodeDb = Pick<
    DynamoDBHandler<typeof Episode>,
    "read" | "updateFields"
>;

export interface DlqRecordPayload {
    episodeId: string;
    eventType: string;
    chunkIndex?: number;
}

/**
 * Extracts `episodeId` and `eventType` metadata from a dead-lettered pipeline SQS record.
 */
export function parseDlqRecord(record: SQSRecord): DlqRecordPayload | null {
    const eventType =
        record.messageAttributes?.eventType?.stringValue?.trim() || "unknown";
    let body: Record<string, unknown>;
    try {
        body = JSON.parse(record.body);
    } catch {
        return null;
    }

    const episodeId =
        typeof body.episodeId === "string" && body.episodeId.trim()
            ? body.episodeId.trim()
            : typeof body.episode_guid === "string" && body.episode_guid.trim()
              ? body.episode_guid.trim()
              : "";
    if (!episodeId) {
        return null;
    }

    const chunkIndex =
        typeof body.chunkIndex === "number" ? body.chunkIndex : undefined;

    return { episodeId, eventType, chunkIndex };
}

/**
 * Marks episodes whose pipeline SQS messages landed in the DLQ as `Error`
 * (without overwriting episodes that already reached `Completed`).
 */
export async function processDlqEvent(
    event: SQSEvent,
    episodeDb: DlqEpisodeDb = new DynamoDBHandler(Episode, EPISODE_TABLE),
    nowIso: () => string = () => new Date().toISOString()
): Promise<{ markedErrorIds: string[]; skippedIds: string[] }> {
    const markedErrorIds: string[] = [];
    const skippedIds: string[] = [];

    for (const record of event.Records) {
        const parsed = parseDlqRecord(record);
        if (!parsed) {
            console.error(
                `DLQ record ${record.messageId} could not be parsed for episodeId:`,
                record.body
            );
            skippedIds.push(record.messageId);
            continue;
        }

        const { episodeId, eventType, chunkIndex } = parsed;
        console.error(
            `[${episodeId}] Processing dead-lettered message (messageId=${record.messageId}, eventType=${eventType}, chunkIndex=${chunkIndex ?? "n/a"})`
        );

        const existing = await episodeDb.read({ episode_guid: episodeId });
        if (!existing) {
            console.warn(
                `[${episodeId}] DLQ episode record not found in DynamoDB; skipping`
            );
            skippedIds.push(episodeId);
            continue;
        }

        if (existing.extraction_status === transactionStatus.Completed) {
            console.warn(
                `[${episodeId}] Episode already Completed; skipping DLQ Error transition`
            );
            skippedIds.push(episodeId);
            continue;
        }

        const stageDetail =
            chunkIndex !== undefined
                ? `${eventType} (chunk ${chunkIndex})`
                : eventType;
        const message = existing.error_message
            ? `Failed in ${stageDetail}: ${existing.error_message}`
            : `Processing failed in ${stageDetail} after retries`;

        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.Error,
                error_message: message.slice(0, 500),
                updated_at: nowIso(),
            }
        );
        markedErrorIds.push(episodeId);
    }

    return { markedErrorIds, skippedIds };
}

export const handler = async (event: SQSEvent): Promise<void> => {
    await processDlqEvent(event);
};
