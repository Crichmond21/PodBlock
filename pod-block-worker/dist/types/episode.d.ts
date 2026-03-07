import { z } from 'zod';
import { transactionStatus } from '../utils/transactionHandler';
export declare const AudioChunkSchema: z.ZodObject<{
    chunkIndex: z.ZodNumber;
    s3Key: z.ZodString;
    startByte: z.ZodNumber;
    endByte: z.ZodNumber;
    durationSeconds: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export type AudioChunkType = z.infer<typeof AudioChunkSchema>;
export declare const Episode: z.ZodObject<{
    title: z.ZodString;
    description: z.ZodString;
    date_published: z.ZodCoercedDate<unknown>;
    mp3_rss_link: z.ZodURL;
    extraction_status: z.ZodDefault<z.ZodEnum<{
        NotStarted: transactionStatus.NotStarted;
        Pending: transactionStatus.Pending;
        Processing: transactionStatus.Processing;
        Transcribing: transactionStatus.Transcribing;
        Succeess: transactionStatus.Succeess;
        Error: transactionStatus.Error;
        Cancelled: transactionStatus.Cancelled;
    }>>;
    episode_guid: z.ZodString;
    podcast_id: z.ZodString;
    path_to_s3: z.ZodOptional<z.ZodString>;
    chunk_count: z.ZodOptional<z.ZodNumber>;
    chunks_metadata: z.ZodOptional<z.ZodArray<z.ZodObject<{
        chunkIndex: z.ZodNumber;
        s3Key: z.ZodString;
        startByte: z.ZodNumber;
        endByte: z.ZodNumber;
        durationSeconds: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>>>;
    transcription_s3_path: z.ZodOptional<z.ZodString>;
    transcription_completed_at: z.ZodOptional<z.ZodString>;
    error_message: z.ZodOptional<z.ZodString>;
}, z.core.$loose>;
//# sourceMappingURL=episode.d.ts.map