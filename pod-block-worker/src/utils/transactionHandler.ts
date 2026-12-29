import { SQSBatchItemFailure, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { z } from 'zod';

export enum transactionStatus {
    NotStarted = "NotStarted",
    Pending = "Pending",
    Processing = "Processing",
    Transcribing = "Transcribing",
    Succeess = "Succeess",
    ExtractingAds = "ExtractingAds",
    AdsExtracted = "AdsExtracted",
    RemovingAds = "RemovingAds",
    Completed = "Completed",
    Error = "Error",
    Cancelled = "Cancelled",
}

export const IN_PROGRESS_STATUS_LIST = [
    transactionStatus.Pending,
    transactionStatus.Processing,
    transactionStatus.Transcribing,
    transactionStatus.Succeess,
    transactionStatus.ExtractingAds,
    transactionStatus.AdsExtracted,
    transactionStatus.RemovingAds,
] as const;

export const IN_PROGRESS_STATUSES = new Set<transactionStatus>(
    IN_PROGRESS_STATUS_LIST
);

const STAGE_PROGRESS_RANK: Partial<Record<transactionStatus, number>> = {
    [transactionStatus.Pending]: 1,
    [transactionStatus.Processing]: 2,
    [transactionStatus.Transcribing]: 3,
    [transactionStatus.Succeess]: 4,
    [transactionStatus.ExtractingAds]: 5,
    [transactionStatus.AdsExtracted]: 6,
    [transactionStatus.RemovingAds]: 7,
    [transactionStatus.Completed]: 8,
};

/**
 * Returns true when an episode's current status is already at or past
 * `stageCompletionStatus`, allowing SQS handlers to short-circuit duplicate
 * redeliveries without re-running expensive transcription, Bedrock, or ffmpeg work.
 */
export function hasStageAlreadyCompleted(
    currentStatus: transactionStatus | undefined,
    stageCompletionStatus: transactionStatus
): boolean {
    if (!currentStatus) return false;
    const currentRank = STAGE_PROGRESS_RANK[currentStatus];
    const targetRank = STAGE_PROGRESS_RANK[stageCompletionStatus];
    return (
        currentRank !== undefined &&
        targetRank !== undefined &&
        currentRank >= targetRank
    );
}

type transactionDetails = {
    eventType: string;
    eventSchema: z.ZodObject;
}

export type sqsHandler = transactionDetails & {
    handle: (event: SQSRecord) => Promise<{ id: string, status: transactionStatus }>
}

export class TransactionHandler {
    handlers: sqsHandler[] = [];

    register(handler: sqsHandler) {
        this.handlers.push(handler)
    }

    async handle(event: SQSEvent): Promise<SQSBatchResponse> {
        console.log('Handling request');

        const batchItemFailures: SQSBatchItemFailure[] = [];

        for (const record of event.Records) {
            const eventType = record.messageAttributes['eventType']?.stringValue;

            if (!eventType) {
                console.warn('Record missing eventType in messageAttributes');
                continue;
            }

            const handler = this.handlers.find(h => h.eventType === eventType);

            if (handler) {
                try {
                    const result = await handler.handle(record);
                    if (result.status === transactionStatus.Error) {
                        console.error(`Handler returned Error status for eventType ${eventType} (messageId=${record.messageId})`);
                        batchItemFailures.push({ itemIdentifier: record.messageId });
                    }
                } catch (error) {
                    console.error(`Error processing eventType ${eventType} (messageId=${record.messageId}):`, error);
                    batchItemFailures.push({ itemIdentifier: record.messageId });
                }
            } else {
                console.warn(`No handler found for eventType: ${eventType}`);
            }
        }

        return { batchItemFailures };
    }
}
