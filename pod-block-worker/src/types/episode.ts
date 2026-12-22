import { z } from 'zod';
import { transactionStatus } from '../utils/transactionHandler';

export const AudioChunkSchema = z.object({
    chunkIndex: z.number().int().nonnegative(),
    s3Key: z.string(),
    startByte: z.number().nonnegative(),
    endByte: z.number().nonnegative(),
    durationSeconds: z.number().positive().optional()
});

export type AudioChunkType = z.infer<typeof AudioChunkSchema>;

export const Episode = z.object({
    title: z.string(),
    description: z.string(),
    date_published: z
        .union([z.string(), z.date()])
        .refine((val) => !Number.isNaN(new Date(val).getTime()), {
            message: "Invalid date_published value"
        })
        .transform((val) => new Date(val).toISOString()),
    mp3_rss_link: z.url(),
    extraction_status: z.enum([
        transactionStatus.NotStarted,
        transactionStatus.Pending,
        transactionStatus.Processing,
        transactionStatus.Transcribing,
        transactionStatus.Succeess,
        transactionStatus.Error,
        transactionStatus.Cancelled
    ]).default(transactionStatus.NotStarted),
    episode_guid: z.string().uuid(),
    
    // "Foreign Keys"
    podcast_id: z.string(),
    path_to_s3: z.string().optional(),
    
    // Multi-step transcription fields
    chunk_count: z.number().int().positive().optional(),
    chunks_metadata: z.array(AudioChunkSchema).optional(),
    transcription_s3_path: z.string().optional(),
    transcription_completed_at: z.string().datetime().optional(),
    error_message: z.string().optional()
}).passthrough();