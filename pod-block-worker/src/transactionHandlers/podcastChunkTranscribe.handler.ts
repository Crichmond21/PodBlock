import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3"
import { SQSRecord } from "aws-lambda"
import { nodewhisper } from "nodejs-whisper"
import { sqsHandler, transactionStatus } from "../utils/transactionHandler"
import * as fs from "fs"
import * as path from "path"
import * as z from "zod"
import { Readable } from "stream"

const s3Client = new S3Client({});

// Define the event schema for chunk transcription
const ChunkTranscriptionSchema = z.object({
    episodeId: z.string(),
    podcastId: z.string(),
    chunkIndex: z.number(),
    s3Key: z.string(),
    totalChunks: z.number()
});

export type ChunkTranscriptionInput = z.infer<typeof ChunkTranscriptionSchema>;

export interface ChunkTranscriptionOutput {
    episodeId: string;
    chunkIndex: number;
    totalChunks: number;
    transcriptionS3Key: string;
    transcriptionJson: {
        text: string;
        segments?: any[];
    };
}

/**
 * Transcribes a single WAV chunk
 * Triggered via SQS event "Podcast:ChunkTranscription"
 */
export const transcribeChunk = async (
    input: ChunkTranscriptionInput
): Promise<ChunkTranscriptionOutput> => {
    const { episodeId, podcastId, chunkIndex, s3Key, totalChunks } = input;

    const tempWavPath = path.join("/tmp", `chunk_${chunkIndex}.wav`);
    const transcriptionDir = path.join("/tmp", `transcription_${chunkIndex}`);

    try {
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription (${chunkIndex + 1}/${totalChunks})`);

        // Ensure temp directories exist
        if (!fs.existsSync(transcriptionDir)) {
            fs.mkdirSync(transcriptionDir, { recursive: true });
        }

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

        // Step 2: Transcribe using nodejs-whisper
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription with base.en model`);
        const transcriptionPath = await nodewhisper(tempWavPath, {
            modelName: "base.en",
            removeWavFileAfterTranscription: false, // We'll clean up manually
            whisperOptions: {
                outputInJson: true
            }
        });

        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription completed`);

        // Step 3: Read and parse transcription
        const transcriptionText = fs.readFileSync(transcriptionPath, 'utf-8');
        const transcriptionJson = JSON.parse(transcriptionText);

        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription text length: ${transcriptionJson.text.length} characters`);

        // Step 4: Upload transcription JSON back to S3
        const transcriptionS3Key = `${podcastId}/${episodeId}/transcriptions/chunk_${chunkIndex}.json`;
        console.log(`[${episodeId}:chunk${chunkIndex}] Uploading transcription to S3: ${transcriptionS3Key}`);
        
        await s3Client.send(
            new PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: transcriptionS3Key,
                Body: transcriptionText,
                ContentType: "application/json"
            })
        );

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
        throw error;
    } finally {
        // Cleanup
        if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
        if (fs.existsSync(transcriptionDir)) {
            fs.rmSync(transcriptionDir, { recursive: true, force: true });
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
        const input = JSON.parse(record.body) as ChunkTranscriptionInput;
        const { episodeId } = input;
        
        try {
            await transcribeChunk(input);
            return { id: episodeId, status: transactionStatus.Processing };
        } catch (error) {
            console.error(`[${episodeId}] Error in chunk transcription:`, error);
            return { id: episodeId, status: transactionStatus.Error };
        }
    }
};

export const PodcastChunkTranscribeHandler = PodcastChunkTranscribeHandlerDef;
