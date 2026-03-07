import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { Episode } from "../types/episode"
import { transactionStatus } from "../utils/transactionHandler"
import { mergeTranscriptions } from "../utils/audioChunker"
import * as fs from "fs"
import * as path from "path"
import { Readable } from "stream"

const s3Client = new S3Client({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");

export interface MergeTranscriptionInput {
    episodeId: string;
    podcastId: string;
    s3KeyPrefix: string;
    chunks: Array<{ chunkIndex: number; s3Key: string }>;
    totalChunks: number;
}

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
 */
export const mergeChunkTranscriptions = async (
    input: MergeTranscriptionInput
): Promise<MergeTranscriptionOutput> => {
    const { episodeId, podcastId, s3KeyPrefix, chunks, totalChunks } = input;

    try {
        console.log(`[${episodeId}] Starting merge transcription for ${totalChunks} chunks`);

        // Step 1: Fetch all chunk transcriptions from S3
        const transcriptionJsons: Array<{ text: string; segments?: any[] }> = [];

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
            const transcriptionJson = JSON.parse(transcriptionText);
            transcriptionJsons.push(transcriptionJson);

            console.log(`[${episodeId}] Chunk ${i} transcription fetched (${transcriptionJson.text.length} chars)`);
        }

        // Step 2: Merge all transcriptions
        console.log(`[${episodeId}] Merging ${totalChunks} transcriptions`);
        const mergedTranscription = mergeTranscriptions(transcriptionJsons);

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

        // Step 4: Update Episode in DynamoDB with success status
        console.log(`[${episodeId}] Updating DynamoDB with completion status`);
        const episode = await episodeDb.read({ episode_guid: episodeId });
        
        if (episode) {
            await episodeDb.write({
                ...episode,
                extraction_status: transactionStatus.Succeess,
                transcription_s3_path: finalTranscriptionKey,
                transcription_completed_at: new Date().toISOString()
            });
        }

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
            const episode = await episodeDb.read({ episode_guid: episodeId });
            if (episode) {
                await episodeDb.write({
                    ...episode,
                    extraction_status: transactionStatus.Error,
                    error_message: error instanceof Error ? error.message : String(error)
                });
            }
        } catch (dbError) {
            console.error(`[${episodeId}] Failed to update error status in DynamoDB:`, dbError);
        }

        throw error;
    }
};

/**
 * For use as a Lambda handler wrapper
 */
export const handler = async (event: MergeTranscriptionInput): Promise<MergeTranscriptionOutput> => {
    return mergeChunkTranscriptions(event);
};
