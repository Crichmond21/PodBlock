"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.handler = exports.mergeChunkTranscriptions = void 0;
const client_s3_1 = require("@aws-sdk/client-s3");
const dynamoDBHandler_1 = require("../utils/dynamoDBHandler");
const episode_1 = require("../types/episode");
const transactionHandler_1 = require("../utils/transactionHandler");
const audioChunker_1 = require("../utils/audioChunker");
const s3Client = new client_s3_1.S3Client({});
const episodeDb = new dynamoDBHandler_1.DynamoDBHandler(episode_1.Episode, "PodBlock-Episode");
const mergeChunkTranscriptions = async (input) => {
    const { episodeId, podcastId, s3KeyPrefix, chunks, totalChunks } = input;
    try {
        console.log(`[${episodeId}] Starting merge transcription for ${totalChunks} chunks`);
        const transcriptionJsons = [];
        for (let i = 0; i < totalChunks; i++) {
            const chunkTranscriptionKey = `${podcastId}/${episodeId}/transcriptions/chunk_${i}.json`;
            console.log(`[${episodeId}] Fetching chunk ${i} transcription from S3`);
            const getObjectResponse = await s3Client.send(new client_s3_1.GetObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: chunkTranscriptionKey
            }));
            const textChunks = [];
            const stream = getObjectResponse.Body;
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
        console.log(`[${episodeId}] Merging ${totalChunks} transcriptions`);
        const mergedTranscription = (0, audioChunker_1.mergeTranscriptions)(transcriptionJsons);
        console.log(`[${episodeId}] Merged transcription length: ${mergedTranscription.text.length} characters`);
        const finalTranscriptionKey = `${s3KeyPrefix}/transcription.json`;
        const finalTranscriptionText = JSON.stringify(mergedTranscription, null, 2);
        console.log(`[${episodeId}] Uploading final transcription to S3: ${finalTranscriptionKey}`);
        await s3Client.send(new client_s3_1.PutObjectCommand({
            Bucket: "pod-block-transcription-assets",
            Key: finalTranscriptionKey,
            Body: finalTranscriptionText,
            ContentType: "application/json"
        }));
        const textTranscriptionKey = `${s3KeyPrefix}/transcription.txt`;
        await s3Client.send(new client_s3_1.PutObjectCommand({
            Bucket: "pod-block-transcription-assets",
            Key: textTranscriptionKey,
            Body: mergedTranscription.text,
            ContentType: "text/plain"
        }));
        console.log(`[${episodeId}] Final transcription uploaded successfully`);
        console.log(`[${episodeId}] Updating DynamoDB with completion status`);
        const episode = await episodeDb.read({ episode_guid: episodeId });
        if (episode) {
            await episodeDb.write({
                ...episode,
                extraction_status: transactionHandler_1.transactionStatus.Succeess,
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
    }
    catch (error) {
        console.error(`[${episodeId}] Error merging transcriptions:`, error);
        try {
            const episode = await episodeDb.read({ episode_guid: episodeId });
            if (episode) {
                await episodeDb.write({
                    ...episode,
                    extraction_status: transactionHandler_1.transactionStatus.Error,
                    error_message: error instanceof Error ? error.message : String(error)
                });
            }
        }
        catch (dbError) {
            console.error(`[${episodeId}] Failed to update error status in DynamoDB:`, dbError);
        }
        throw error;
    }
};
exports.mergeChunkTranscriptions = mergeChunkTranscriptions;
const handler = async (event) => {
    return (0, exports.mergeChunkTranscriptions)(event);
};
exports.handler = handler;
//# sourceMappingURL=podcastMergeTranscribe.handler.js.map