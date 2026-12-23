import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3"
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"
import { SQSRecord } from "aws-lambda"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { Episode } from "../types/episode"
import { sqsHandler, transactionStatus } from "../utils/transactionHandler"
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
}

/**
 * Merges transcriptions from all chunks and produces final output
 * Triggered via SQS event "Podcast:MergeTranscription"
 */
export const mergeChunkTranscriptions = async (
    input: MergeTranscriptionInput
): Promise<MergeTranscriptionOutput> => {
    const { episodeId, podcastId, s3KeyPrefix, chunks, totalChunks } = input;

    try {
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
            
            const getObjectResponse = await s3Client.send(
                new GetObjectCommand({
                    Bucket: "pod-block-transcription-assets",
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
        
        await s3Client.send(
            new PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: finalTranscriptionKey,
                Body: finalTranscriptionText,
                ContentType: "application/json"
            })
        );

        // Also upload as plain text for easy reading
        const textTranscriptionKey = `${s3KeyPrefix}/transcription.txt`;
        await s3Client.send(
            new PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: textTranscriptionKey,
                Body: mergedTranscription.text,
                ContentType: "text/plain"
            })
        );

        console.log(`[${episodeId}] Final transcription uploaded successfully`);

        // Step 4: Update Episode in DynamoDB with completion status
        console.log(`[${episodeId}] Updating DynamoDB with completion status`);
        const now = new Date().toISOString();
        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.Succeess,
                transcription_s3_path: finalTranscriptionKey,
                transcription_completed_at: now,
                updated_at: now
            },
            ["error_message"]
        );

        // Step 5: Dispatch Podcast:ExtractAds to identify ad intervals
        const queueUrl = process.env.QUEUE_URL;
        if (!queueUrl) {
            throw new Error("QUEUE_URL environment variable not set");
        }

        console.log(`[${episodeId}] Dispatching Podcast:ExtractAds`);
        await sqsClient.send(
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

        const preview = mergedTranscription.text.substring(0, 200);
        console.log(`[${episodeId}] Merge transcription completed successfully`);

        return {
            episodeId,
            podcastId,
            s3KeyPrefix,
            finalTranscriptionKey,
            transcriptionPreview: preview,
            totalChunks
        };

    } catch (error) {
        console.error(`[${episodeId}] Error merging transcriptions:`, error);
        
        // Update Episode with error status
        try {
            await episodeDb.updateFields(
                { episode_guid: episodeId },
                {
                    extraction_status: transactionStatus.Error,
                    error_message: error instanceof Error ? error.message : String(error)
                }
            );
        } catch (dbError) {
            console.error(`[${episodeId}] Failed to update error status in DynamoDB:`, dbError);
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
