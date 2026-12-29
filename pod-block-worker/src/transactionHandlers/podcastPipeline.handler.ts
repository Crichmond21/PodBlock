import { SQSRecord } from "aws-lambda"
import { Episode } from "../types/episode"
import {
    hasStageAlreadyCompleted,
    sqsHandler,
    transactionStatus,
} from "../utils/transactionHandler"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3"
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"
import * as fs from "fs"
import * as path from "path"
import ffmpeg from "fluent-ffmpeg"
import ffmpegStatic from "ffmpeg-static"
import { chunkWavFile, extractWavChunk, AudioChunk } from "../utils/audioChunker"
import { safeDownloadAudioToFile } from "../utils/urlValidator"

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");

// Set ffmpeg path from ffmpeg-static
if (ffmpegStatic) {
    ffmpeg.setFfmpegPath(ffmpegStatic);
}

interface PipelineResult {
    episodeId: string;
    podcastId: string;
    s3KeyPrefix: string;
    chunks: AudioChunk[];
    totalChunks: number;
}

const PodcastPipelineHandlerDef: sqsHandler = {
    eventType: "Podcast:Published",
    eventSchema: Episode,
    handle: async (record: SQSRecord) => {
        const episodeData = JSON.parse(record.body);
        const episodeId = episodeData.episode_guid;
        const podcastId = episodeData.podcast_id;

        let pipelineResult: PipelineResult | null = null;
        let statusAdvanced = false;
        let dispatchedDownstream = false;

        try {
            // Update status to processing (ensure item exists on legacy callers, otherwise partial update)
            const existingEpisode = await episodeDb.read({ episode_guid: episodeId });
            if (
                existingEpisode &&
                hasStageAlreadyCompleted(
                    existingEpisode.extraction_status,
                    transactionStatus.Transcribing
                )
            ) {
                console.log(
                    `[${episodeId}] Episode already at status=${existingEpisode.extraction_status}; skipping duplicate Podcast:Published delivery`
                );
                return { id: episodeId, status: existingEpisode.extraction_status };
            }
            const now = new Date().toISOString();
            if (existingEpisode) {
                await episodeDb.updateFields(
                    { episode_guid: episodeId },
                    { extraction_status: transactionStatus.Processing, updated_at: now },
                    ["error_message"]
                );
            } else {
                await episodeDb.write({
                    ...episodeData,
                    extraction_status: transactionStatus.Processing,
                    created_at: now,
                    updated_at: now,
                });
            }

            const s3KeyPrefix = `${podcastId}/${episodeId}`;
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);

            console.log(`[${episodeId}] Starting pipeline: download → convert → chunk`);

            // Step 1: Download MP3 from RSS link (SSRF-safe, redirect-validated)
            console.log(`[${episodeId}] Downloading MP3 from ${episodeData.mp3_rss_link}`);
            await safeDownloadAudioToFile(episodeData.mp3_rss_link, tempMp3Path, {
                timeoutMs: 300000,
            });

            const mp3Stats = fs.statSync(tempMp3Path);
            console.log(`[${episodeId}] Downloaded MP3: ${(mp3Stats.size / 1024 / 1024).toFixed(2)}MB`);

            // Step 2: Convert MP3 to WAV (16kHz, mono, pcm_s16le) for whisper
            console.log(`[${episodeId}] Converting MP3 to WAV`);
            await new Promise((resolve, reject) => {
                ffmpeg(tempMp3Path)
                    .toFormat('wav')
                    .audioChannels(1)
                    .audioFrequency(16000)
                    .audioCodec('pcm_s16le')
                    .on('error', reject)
                    .on('end', resolve)
                    .save(tempWavPath);
            });

            const wavStats = fs.statSync(tempWavPath);
            console.log(`[${episodeId}] Converted to WAV: ${(wavStats.size / 1024 / 1024).toFixed(2)}MB`);

            // Step 3: Upload original MP3 to S3 (tagged for lifecycle expiry after raw audio retention window)
            console.log(`[${episodeId}] Uploading MP3 to S3`);
            await s3Client.send(new PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: `${s3KeyPrefix}/audio.mp3`,
                Body: fs.createReadStream(tempMp3Path),
                ContentLength: mp3Stats.size,
                ContentType: "audio/mpeg",
                Tagging: "lifecycle=raw-audio"
            }));

            // Step 4: Chunk the WAV file
            console.log(`[${episodeId}] Chunking WAV file`);
            const chunkingResult = await chunkWavFile(tempWavPath, episodeId, podcastId, 10);
            console.log(`[${episodeId}] Created ${chunkingResult.totalChunks} chunks`);

            // Step 5: Extract and upload each chunk
            console.log(`[${episodeId}] Uploading chunks to S3`);
            for (const chunk of chunkingResult.chunks) {
                const chunkPath = path.join("/tmp", `chunk_${chunk.chunkIndex}.wav`);
                
                await extractWavChunk(
                    tempWavPath,
                    chunkPath,
                    chunk.startByte,
                    chunk.endByte
                );

                const chunkData = fs.readFileSync(chunkPath);
                await s3Client.send(new PutObjectCommand({
                    Bucket: "pod-block-transcription-assets",
                    Key: chunk.s3Key,
                    Body: chunkData,
                    ContentType: "audio/wav",
                    Tagging: "lifecycle=chunk"
                }));

                // Cleanup chunk file
                if (fs.existsSync(chunkPath)) fs.unlinkSync(chunkPath);
                
                console.log(`[${episodeId}] Uploaded chunk ${chunk.chunkIndex + 1}/${chunkingResult.totalChunks}`);
            }

            pipelineResult = {
                episodeId,
                podcastId,
                s3KeyPrefix,
                chunks: chunkingResult.chunks,
                totalChunks: chunkingResult.totalChunks
            };

            const queueUrl = process.env.QUEUE_URL;
            if (!queueUrl) {
                throw new Error("QUEUE_URL environment variable not set");
            }

            // Update status to awaiting transcription
            await episodeDb.updateFields(
                { episode_guid: episodeId },
                {
                    extraction_status: transactionStatus.Transcribing,
                    path_to_s3: s3KeyPrefix,
                    chunk_count: chunkingResult.totalChunks,
                    chunks_metadata: chunkingResult.chunks,
                    updated_at: new Date().toISOString()
                },
                ["completed_chunk_indices"]
            );
            statusAdvanced = true;

            console.log(`[${episodeId}] Sending ${chunkingResult.totalChunks} chunk transcription messages to SQS`);
            
            // Send individual chunk transcription messages
            for (const chunk of chunkingResult.chunks) {
                await sqsClient.send(new SendMessageCommand({
                    QueueUrl: queueUrl,
                    MessageBody: JSON.stringify({
                        episodeId,
                        podcastId,
                        chunkIndex: chunk.chunkIndex,
                        s3Key: chunk.s3Key,
                        totalChunks: chunkingResult.totalChunks,
                        durationSeconds: chunk.durationSeconds
                    }),
                    MessageAttributes: {
                        eventType: {
                            StringValue: "Podcast:ChunkTranscription",
                            DataType: "String"
                        }
                    }
                }));
            }
            dispatchedDownstream = true;

            console.log(`[${episodeId}] Pipeline completed successfully`);
            return { id: episodeId, status: transactionStatus.Transcribing };

        } catch (error) {
            console.error(`[${episodeId}] Error in PodcastPipelineHandler:`, error);
            
            // Record error_message without prematurely setting extraction_status=Error so SQS
            // retries cleanly; entries/dlq.ts marks extraction_status=Error if all retries exhaust.
            // If SQS fan-out failed after advancing status to Transcribing, revert to Processing
            // so the retry is not skipped by the idempotency guard.
            try {
                await episodeDb.updateFields(
                    { episode_guid: episodeId },
                    {
                        ...(statusAdvanced && !dispatchedDownstream
                            ? { extraction_status: transactionStatus.Processing }
                            : {}),
                        error_message: error instanceof Error ? error.message : String(error),
                        updated_at: new Date().toISOString()
                    }
                );
            } catch (dbError) {
                console.error(`[${episodeId}] Failed to update error_message in DynamoDB:`, dbError);
            }

            return { id: episodeId, status: transactionStatus.Error };
        } finally {
            // Cleanup /tmp
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);
            
            if (fs.existsSync(tempMp3Path)) fs.unlinkSync(tempMp3Path);
            if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
        }
    }
}

export const PodcastPipelineHandler = PodcastPipelineHandlerDef;
