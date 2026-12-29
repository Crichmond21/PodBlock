import {
    S3Client,
    GetObjectCommand,
    PutObjectCommand,
    DeleteObjectsCommand
} from "@aws-sdk/client-s3"
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"
import { SQSRecord } from "aws-lambda"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { Episode } from "../types/episode"
import {
    hasStageAlreadyCompleted,
    sqsHandler,
    transactionStatus,
} from "../utils/transactionHandler"
import {
    mergeTranscriptions,
    NormalizedTranscription,
    normalizeWhisperOutput
} from "../utils/audioChunker"
import * as z from "zod"
import { Readable } from "stream"

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");
const ASSETS_BUCKET = "pod-block-transcription-assets";
const MAX_S3_DELETE_BATCH = 1000;

// Define the event schema for merge transcription
const MergeTranscriptionSchema = z.object({
    episodeId: z.string(),
    podcastId: z.string(),
    s3KeyPrefix: z.string(),
    chunks: z.array(z.object({
        chunkIndex: z.number(),
        s3Key: z.string(),
        durationSeconds: z.number().positive().optional()
    })),
    totalChunks: z.number()
});

export type MergeTranscriptionInput = z.infer<typeof MergeTranscriptionSchema>;

export interface MergeTranscriptionOutput {
    episodeId: string;
    podcastId: string;
    s3KeyPrefix: string;
    finalTranscriptionKey: string;
    transcriptionPreview: string;
    totalChunks: number;
    deletedChunksCount?: number;
}

export interface MergeTranscribeDeps {
    s3Client?: Pick<S3Client, "send">;
    sqsClient?: Pick<SQSClient, "send">;
    episodeDb?: Pick<DynamoDBHandler<typeof Episode>, "updateFields"> &
        Partial<Pick<DynamoDBHandler<typeof Episode>, "read">>;
    queueUrl?: string;
}

/**
 * Collects unique S3 keys for intermediate WAV chunks belonging to an episode.
 */
export function collectIntermediateChunkWavKeys(
    s3KeyPrefix: string,
    chunks: MergeTranscriptionInput["chunks"],
    totalChunks: number
): string[] {
    const keys = new Set<string>();
    for (const chunk of chunks) {
        if (chunk.s3Key && chunk.s3Key.endsWith(".wav")) {
            keys.add(chunk.s3Key);
        }
    }
    if (keys.size === 0 && totalChunks > 0) {
        for (let i = 0; i < totalChunks; i++) {
            keys.add(`${s3KeyPrefix}/chunks/chunk_${i}.wav`);
        }
    }
    return Array.from(keys);
}

/**
 * Deletes intermediate WAV chunk objects from S3 in batches of up to 1,000.
 * Best-effort: logs warnings on partial or request errors without throwing.
 */
export async function cleanupIntermediateChunks(
    s3: Pick<S3Client, "send">,
    bucket: string,
    keys: string[],
    episodeId: string
): Promise<number> {
    if (keys.length === 0) {
        return 0;
    }

    let deletedCount = 0;
    for (let i = 0; i < keys.length; i += MAX_S3_DELETE_BATCH) {
        const batch = keys.slice(i, i + MAX_S3_DELETE_BATCH);
        const response = await s3.send(
            new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: {
                    Objects: batch.map((Key) => ({ Key })),
                    Quiet: true,
                },
            })
        );
        const errorCount = response.Errors?.length ?? 0;
        if (errorCount > 0) {
            console.warn(
                `[${episodeId}] Failed to delete ${errorCount}/${batch.length} intermediate chunk(s):`,
                response.Errors
            );
        }
        deletedCount += Math.max(0, batch.length - errorCount);
    }

    return deletedCount;
}

/**
 * Merges transcriptions from all chunks and produces final output
 * Triggered via SQS event "Podcast:MergeTranscription"
 */
export const mergeChunkTranscriptions = async (
    input: MergeTranscriptionInput,
    deps: MergeTranscribeDeps = {}
): Promise<MergeTranscriptionOutput> => {
    const { episodeId, podcastId, s3KeyPrefix, chunks, totalChunks } = input;
    const s3 = deps.s3Client ?? s3Client;
    const sqs = deps.sqsClient ?? sqsClient;
    const db = deps.episodeDb ?? episodeDb;
    let statusAdvanced = false;
    let dispatchedDownstream = false;

    try {
        if (db.read) {
            const existing = await db.read({ episode_guid: episodeId });
            if (
                existing &&
                hasStageAlreadyCompleted(
                    existing.extraction_status,
                    transactionStatus.Succeess
                )
            ) {
                const finalKey =
                    existing.transcription_s3_path ??
                    `${s3KeyPrefix}/transcription.json`;
                console.log(
                    `[${episodeId}] Episode already at status=${existing.extraction_status}; skipping duplicate MergeTranscription delivery`
                );
                return {
                    episodeId,
                    podcastId,
                    s3KeyPrefix,
                    finalTranscriptionKey: finalKey,
                    transcriptionPreview: "",
                    totalChunks,
                    deletedChunksCount: 0,
                };
            }
        }

        console.log(`[${episodeId}] Starting merge transcription for ${totalChunks} chunks`);

        const durationByIndex = new Map<number, number | undefined>(
            chunks.map((chunk): [number, number | undefined] => [
                chunk.chunkIndex,
                chunk.durationSeconds
            ])
        );

        // Step 1: Fetch all chunk transcriptions from S3
        const transcriptionJsons: NormalizedTranscription[] = [];
        const chunkDurationsSeconds: Array<number | undefined> = [];

        for (let i = 0; i < totalChunks; i++) {
            const chunkTranscriptionKey = `${podcastId}/${episodeId}/transcriptions/chunk_${i}.json`;
            
            console.log(`[${episodeId}] Fetching chunk ${i} transcription from S3`);
            
            const getObjectResponse = await s3.send(
                new GetObjectCommand({
                    Bucket: ASSETS_BUCKET,
                    Key: chunkTranscriptionKey
                })
            );

            // Convert stream to string
            const textChunks: string[] = [];
            const stream = getObjectResponse.Body as Readable;
            
            await new Promise((resolve, reject) => {
                stream.on('data', (chunk) => textChunks.push(chunk.toString('utf-8')));
                stream.on('error', reject);
                stream.on('end', resolve);
            });

            const transcriptionText = textChunks.join('');
            const normalizedChunk = normalizeWhisperOutput(
                JSON.parse(transcriptionText),
                durationByIndex.get(i)
            );
            transcriptionJsons.push(normalizedChunk);
            chunkDurationsSeconds.push(durationByIndex.get(i) ?? normalizedChunk.durationSeconds);

            console.log(`[${episodeId}] Chunk ${i} transcription fetched (${normalizedChunk.text.length} chars)`);
        }

        // Step 2: Merge all transcriptions with cumulative time offsets
        console.log(`[${episodeId}] Merging ${totalChunks} transcriptions`);
        const mergedTranscription = mergeTranscriptions(transcriptionJsons, chunkDurationsSeconds);

        console.log(`[${episodeId}] Merged transcription length: ${mergedTranscription.text.length} characters`);

        // Step 3: Upload final transcription to S3
        const finalTranscriptionKey = `${s3KeyPrefix}/transcription.json`;
        const finalTranscriptionText = JSON.stringify(mergedTranscription, null, 2);

        console.log(`[${episodeId}] Uploading final transcription to S3: ${finalTranscriptionKey}`);
        
        await s3.send(
            new PutObjectCommand({
                Bucket: ASSETS_BUCKET,
                Key: finalTranscriptionKey,
                Body: finalTranscriptionText,
                ContentType: "application/json"
            })
        );

        // Also upload as plain text for easy reading
        const textTranscriptionKey = `${s3KeyPrefix}/transcription.txt`;
        await s3.send(
            new PutObjectCommand({
                Bucket: ASSETS_BUCKET,
                Key: textTranscriptionKey,
                Body: mergedTranscription.text,
                ContentType: "text/plain"
            })
        );

        console.log(`[${episodeId}] Final transcription uploaded successfully`);

        const queueUrl = deps.queueUrl ?? process.env.QUEUE_URL;
        if (!queueUrl) {
            throw new Error("QUEUE_URL environment variable not set");
        }

        // Step 4: Update Episode in DynamoDB with completion status
        console.log(`[${episodeId}] Updating DynamoDB with completion status`);
        const now = new Date().toISOString();
        await db.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.Succeess,
                transcription_s3_path: finalTranscriptionKey,
                transcription_completed_at: now,
                updated_at: now
            },
            ["error_message"]
        );
        statusAdvanced = true;

        // Step 5: Dispatch Podcast:ExtractAds to identify ad intervals
        console.log(`[${episodeId}] Dispatching Podcast:ExtractAds`);
        await sqs.send(
            new SendMessageCommand({
                QueueUrl: queueUrl,
                MessageBody: JSON.stringify({
                    episodeId,
                    podcastId,
                    s3KeyPrefix,
                    transcriptionS3Key: finalTranscriptionKey,
                    ...(mergedTranscription.durationSeconds !== undefined
                        ? { durationSeconds: mergedTranscription.durationSeconds }
                        : {})
                }),
                MessageAttributes: {
                    eventType: {
                        StringValue: "Podcast:ExtractAds",
                        DataType: "String"
                    }
                }
            })
        );
        dispatchedDownstream = true;

        // Step 6: Best-effort cleanup of intermediate WAV chunks (~60% S3 footprint reduction)
        let deletedChunksCount = 0;
        const chunkWavKeys = collectIntermediateChunkWavKeys(s3KeyPrefix, chunks, totalChunks);
        try {
            deletedChunksCount = await cleanupIntermediateChunks(
                s3,
                ASSETS_BUCKET,
                chunkWavKeys,
                episodeId
            );
            console.log(
                `[${episodeId}] Cleaned up ${deletedChunksCount}/${chunkWavKeys.length} intermediate WAV chunk(s) from S3`
            );
        } catch (cleanupError) {
            console.warn(
                `[${episodeId}] Failed to clean up intermediate WAV chunks (lifecycle rule will expire them):`,
                cleanupError
            );
        }

        const preview = mergedTranscription.text.substring(0, 200);
        console.log(`[${episodeId}] Merge transcription completed successfully`);

        return {
            episodeId,
            podcastId,
            s3KeyPrefix,
            finalTranscriptionKey,
            transcriptionPreview: preview,
            totalChunks,
            deletedChunksCount
        };

    } catch (error) {
        console.error(`[${episodeId}] Error merging transcriptions:`, error);
        
        // Record error_message without prematurely setting extraction_status=Error so SQS
        // retries cleanly; entries/dlq.ts marks extraction_status=Error if all retries exhaust.
        // If SQS dispatch failed after advancing status, revert to Transcribing so retry runs.
        try {
            await db.updateFields(
                { episode_guid: episodeId },
                {
                    ...(statusAdvanced && !dispatchedDownstream
                        ? { extraction_status: transactionStatus.Transcribing }
                        : {}),
                    error_message: error instanceof Error ? error.message : String(error),
                    updated_at: new Date().toISOString(),
                }
            );
        } catch (dbError) {
            console.error(`[${episodeId}] Failed to record error_message in DynamoDB:`, dbError);
        }

        throw error;
    }
};

/**
 * SQS Handler for merge transcription events
 */
const PodcastMergeTranscribeHandlerDef: sqsHandler = {
    eventType: "Podcast:MergeTranscription",
    eventSchema: MergeTranscriptionSchema,
    handle: async (record: SQSRecord) => {
        const input = MergeTranscriptionSchema.parse(JSON.parse(record.body));
        const { episodeId } = input;
        
        await mergeChunkTranscriptions(input);
        return { id: episodeId, status: transactionStatus.Succeess };
    }
};

export const PodcastMergeTranscribeHandler = PodcastMergeTranscribeHandlerDef;
