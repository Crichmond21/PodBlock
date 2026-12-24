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

export const AdIntervalSchema = z.object({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
    confidence: z.enum(["high", "medium", "low"]).default("medium"),
    adType: z.enum([
        "host_read",
        "dynamic_insertion",
        "promo",
        "sponsor_mention",
        "unknown"
    ]).default("unknown"),
    sponsor: z.string().optional(),
    reason: z.string().min(1).default("Detected advertisement segment")
}).refine((interval) => interval.endSeconds > interval.startSeconds, {
    message: "endSeconds must be greater than startSeconds"
});

export type AdInterval = z.infer<typeof AdIntervalSchema>;

export const AdExtractionResultSchema = z.object({
    ad_intervals: z.array(AdIntervalSchema)
});

export type AdExtractionResult = z.infer<typeof AdExtractionResultSchema>;

export const AdFlagIssueTypeSchema = z.enum([
    "missed_ad",
    "false_positive",
    "bad_boundaries",
    "other",
]);

export type AdFlagIssueType = z.infer<typeof AdFlagIssueTypeSchema>;

export const AdFlagSchema = z.object({
    flag_id: z.string().min(1),
    user_id: z.string().min(1),
    user_email: z.string().optional(),
    interval_index: z.number().int().nonnegative().optional(),
    start_seconds: z.number().nonnegative().optional(),
    end_seconds: z.number().positive().optional(),
    sponsor: z.string().optional(),
    issue_type: AdFlagIssueTypeSchema.default("bad_boundaries"),
    note: z.string().max(500).default(""),
    created_at: z.string().datetime(),
});

export type AdFlag = z.infer<typeof AdFlagSchema>;

export const AudioKeepSegmentSchema = z.object({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
}).refine((seg) => seg.endSeconds > seg.startSeconds, {
    message: "endSeconds must be greater than startSeconds"
});

export type AudioKeepSegment = z.infer<typeof AudioKeepSegmentSchema>;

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
        transactionStatus.ExtractingAds,
        transactionStatus.AdsExtracted,
        transactionStatus.RemovingAds,
        transactionStatus.Completed,
        transactionStatus.Error,
        transactionStatus.Cancelled
    ]).default(transactionStatus.NotStarted),
    episode_guid: z.string().min(1),
    raw_guid: z.string().min(1).optional(),
    
    // "Foreign Keys"
    podcast_id: z.string().min(1),
    podcast_title: z.string().optional(),
    requested_by_user_id: z.string().min(1).optional(),
    path_to_s3: z.string().optional(),
    created_at: z.string().datetime().optional(),
    updated_at: z.string().datetime().optional(),
    
    // Multi-step transcription fields
    chunk_count: z.number().int().positive().optional(),
    chunks_metadata: z.array(AudioChunkSchema).optional(),
    completed_chunk_indices: z.any().optional(),
    transcription_s3_path: z.string().optional(),
    transcription_completed_at: z.string().datetime().optional(),

    // Ad extraction fields
    ad_intervals: z.array(AdIntervalSchema).optional(),
    ad_extraction_model: z.string().optional(),
    ad_intervals_s3_path: z.string().optional(),
    ad_extraction_completed_at: z.string().datetime().optional(),
    ad_extraction_usage: z.object({
        inputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative()
    }).optional(),
    ad_flags: z.array(AdFlagSchema).optional(),

    // Clean audio stitching fields
    clean_audio_s3_path: z.string().optional(),
    clean_audio_duration_seconds: z.number().nonnegative().optional(),
    ads_removed_seconds: z.number().nonnegative().optional(),
    kept_audio_segments: z.array(AudioKeepSegmentSchema).optional(),
    ad_removal_completed_at: z.string().datetime().optional(),

    error_message: z.string().optional()
}).passthrough();