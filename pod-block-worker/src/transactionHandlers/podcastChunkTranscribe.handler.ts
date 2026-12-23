import { execFile } from "child_process"
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3"
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"
import { SQSRecord } from "aws-lambda"
import { nodewhisper } from "nodejs-whisper"
import { sqsHandler, transactionStatus } from "../utils/transactionHandler"
import { DynamoDBHandler } from "../utils/dynamoDBHandler"
import { Episode } from "../types/episode"
import {
    AudioChunk,
    NormalizedTranscription,
    normalizeWhisperOutput
} from "../utils/audioChunker"
import * as fs from "fs"
import * as path from "path"
import * as z from "zod"
import { Readable } from "stream"

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");

function resolveWhisperBinaryAndModel(): { binPath: string; modelPath: string } | null {
    const cppDir = path.join(
        process.cwd(),
        "node_modules",
        "nodejs-whisper",
        "cpp",
        "whisper.cpp"
    );
    const candidates = [
        path.join(cppDir, "build", "bin", "whisper-cli"),
        path.join(cppDir, "build", "whisper-cli"),
    ];
    const binPath = candidates.find((p) => fs.existsSync(p));
    const modelPath = path.join(cppDir, "models", "ggml-base.en.bin");
    if (binPath && fs.existsSync(modelPath)) {
        return { binPath, modelPath };
    }
    return null;
}

// Define the event schema for chunk transcription
const ChunkTranscriptionSchema = z.object({
    episodeId: z.string(),
    podcastId: z.string(),
    chunkIndex: z.number(),
    s3Key: z.string(),
    totalChunks: z.number(),
    durationSeconds: z.number().positive().optional()
});

export type ChunkTranscriptionInput = z.infer<typeof ChunkTranscriptionSchema>;

export interface ChunkTranscriptionOutput {
    episodeId: string;
    chunkIndex: number;
    totalChunks: number;
    transcriptionS3Key: string;
    transcriptionJson: NormalizedTranscription;
}

/**
 * Transcribes a single WAV chunk
 * Triggered via SQS event "Podcast:ChunkTranscription"
 */
export const transcribeChunk = async (
    input: ChunkTranscriptionInput
): Promise<ChunkTranscriptionOutput> => {
    const { episodeId, podcastId, chunkIndex, s3Key, totalChunks, durationSeconds } = input;

    const tempWavPath = path.join("/tmp", `${episodeId}_chunk_${chunkIndex}.wav`);
    let transcriptionPath: string | null = null;

    try {
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription (${chunkIndex + 1}/${totalChunks})`);

        // Step 1: Download WAV chunk from S3
        console.log(`[${episodeId}:chunk${chunkIndex}] Downloading chunk from S3: ${s3Key}`);
        const getObjectResponse = await s3Client.send(
            new GetObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: s3Key
            })
        );

        // Convert stream to buffer
        const chunks: Buffer[] = [];
        const stream = getObjectResponse.Body as Readable;
        
        await new Promise((resolve, reject) => {
            stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            stream.on('error', reject);
            stream.on('end', resolve);
        });

        const wavBuffer = Buffer.concat(chunks);
        fs.writeFileSync(tempWavPath, wavBuffer);

        console.log(`[${episodeId}:chunk${chunkIndex}] Downloaded chunk: ${(wavBuffer.length / 1024 / 1024).toFixed(2)}MB`);

        // Step 2: Transcribe using whisper-cli with -mc 0 (disable cross-window text context so
        // decoder repetition loops cannot cascade) and -sns (suppress non-speech tokens),
        // falling back to nodewhisper if binary layout differs.
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription with base.en model`);
        const whisperBin = resolveWhisperBinaryAndModel();
        if (whisperBin) {
            await new Promise<void>((resolve, reject) => {
                execFile(
                    whisperBin.binPath,
                    [
                        "-mc",
                        "0",
                        "-sns",
                        "-l",
                        "en",
                        "-oj",
                        "-m",
                        whisperBin.modelPath,
                        "-f",
                        tempWavPath,
                    ],
                    { maxBuffer: 10 * 1024 * 1024 },
                    (error, _stdout, stderr) => {
                        if (error) {
                            reject(
                                new Error(
                                    `whisper-cli failed: ${stderr || error.message}`
                                )
                            );
                            return;
                        }
                        resolve();
                    }
                );
            });
        } else {
            await nodewhisper(tempWavPath, {
                modelName: "base.en",
                removeWavFileAfterTranscription: false,
                whisperOptions: {
                    language: "en",
                    outputInJson: true
                }
            });
        }

        const expectedJsonPath = `${tempWavPath}.json`;
        const fallbackJsonPath = tempWavPath.replace(/\.wav$/i, ".json");
        if (fs.existsSync(expectedJsonPath)) {
            transcriptionPath = expectedJsonPath;
        } else if (fs.existsSync(fallbackJsonPath)) {
            transcriptionPath = fallbackJsonPath;
        } else {
            throw new Error(
                `Expected whisper JSON output at ${expectedJsonPath} (or ${fallbackJsonPath}), but file was not created`
            );
        }

        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription completed (${transcriptionPath})`);

        // Step 3: Read, parse, and normalize transcription
        const rawTranscriptionText = fs.readFileSync(transcriptionPath, 'utf-8');
        const rawTranscriptionJson = JSON.parse(rawTranscriptionText);
        const transcriptionJson = normalizeWhisperOutput(rawTranscriptionJson, durationSeconds);

        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription text length: ${transcriptionJson.text.length} characters`);

        // Step 4: Upload normalized transcription JSON back to S3
        const transcriptionS3Key = `${podcastId}/${episodeId}/transcriptions/chunk_${chunkIndex}.json`;
        console.log(`[${episodeId}:chunk${chunkIndex}] Uploading transcription to S3: ${transcriptionS3Key}`);
        
        await s3Client.send(
            new PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: transcriptionS3Key,
                Body: JSON.stringify(transcriptionJson),
                ContentType: "application/json",
                Tagging: "lifecycle=chunk"
            })
        );

        // Step 5: Atomically record chunk completion and dispatch merge once all chunks finish
        const completion = await episodeDb.recordCompletedChunk(
            { episode_guid: episodeId },
            chunkIndex
        );

        if (completion.added) {
            console.log(
                `[${episodeId}:chunk${chunkIndex}] Recorded completion (${completion.completedCount}/${totalChunks})`
            );

            if (completion.completedCount >= totalChunks) {
                const queueUrl = process.env.QUEUE_URL;
                if (!queueUrl) {
                    throw new Error("QUEUE_URL environment variable not set");
                }

                const s3KeyPrefix =
                    typeof completion.item?.path_to_s3 === "string"
                        ? completion.item.path_to_s3
                        : `${podcastId}/${episodeId}`;

                const metadataChunks = Array.isArray(completion.item?.chunks_metadata)
                    ? (completion.item.chunks_metadata as AudioChunk[]).map((c) => ({
                          chunkIndex: c.chunkIndex,
                          s3Key: c.s3Key,
                          ...(typeof c.durationSeconds === "number"
                              ? { durationSeconds: c.durationSeconds }
                              : {})
                      }))
                    : Array.from({ length: totalChunks }, (_, idx) => ({
                          chunkIndex: idx,
                          s3Key: `${s3KeyPrefix}/chunks/chunk_${idx}.wav`
                      }));

                console.log(`[${episodeId}] All chunks completed; dispatching Podcast:MergeTranscription`);
                await sqsClient.send(
                    new SendMessageCommand({
                        QueueUrl: queueUrl,
                        MessageBody: JSON.stringify({
                            episodeId,
                            podcastId,
                            s3KeyPrefix,
                            chunks: metadataChunks,
                            totalChunks
                        }),
                        MessageAttributes: {
                            eventType: {
                                StringValue: "Podcast:MergeTranscription",
                                DataType: "String"
                            }
                        }
                    })
                );
            }
        } else {
            console.log(`[${episodeId}:chunk${chunkIndex}] Chunk already recorded as completed; skipping duplicate count`);
        }

        console.log(`[${episodeId}:chunk${chunkIndex}] Chunk transcription completed successfully`);

        return {
            episodeId,
            chunkIndex,
            totalChunks,
            transcriptionS3Key,
            transcriptionJson
        };

    } catch (error) {
        console.error(`[${episodeId}:chunk${chunkIndex}] Error transcribing chunk:`, error);
        try {
            await episodeDb.updateFields(
                { episode_guid: episodeId },
                { error_message: error instanceof Error ? error.message : String(error) }
            );
        } catch (dbError) {
            console.error(`[${episodeId}:chunk${chunkIndex}] Failed to record error_message in DynamoDB:`, dbError);
        }
        throw error;
    } finally {
        // Cleanup
        if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
        if (transcriptionPath && fs.existsSync(transcriptionPath)) {
            fs.unlinkSync(transcriptionPath);
        }
    }
};

/**
 * SQS Handler for chunk transcription events
 */
const PodcastChunkTranscribeHandlerDef: sqsHandler = {
    eventType: "Podcast:ChunkTranscription",
    eventSchema: ChunkTranscriptionSchema,
    handle: async (record: SQSRecord) => {
        const input = ChunkTranscriptionSchema.parse(JSON.parse(record.body));
        const { episodeId } = input;
        
        await transcribeChunk(input);
        return { id: episodeId, status: transactionStatus.Processing };
    }
};

export const PodcastChunkTranscribeHandler = PodcastChunkTranscribeHandlerDef;
