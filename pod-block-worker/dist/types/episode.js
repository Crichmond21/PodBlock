"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Episode = exports.AudioChunkSchema = void 0;
const zod_1 = require("zod");
const transactionHandler_1 = require("../utils/transactionHandler");
exports.AudioChunkSchema = zod_1.z.object({
    chunkIndex: zod_1.z.number().int().nonnegative(),
    s3Key: zod_1.z.string(),
    startByte: zod_1.z.number().nonnegative(),
    endByte: zod_1.z.number().nonnegative(),
    durationSeconds: zod_1.z.number().positive().optional()
});
exports.Episode = zod_1.z.object({
    title: zod_1.z.string(),
    description: zod_1.z.string(),
    date_published: zod_1.z.coerce.date(),
    mp3_rss_link: zod_1.z.url(),
    extraction_status: zod_1.z.enum([
        transactionHandler_1.transactionStatus.NotStarted,
        transactionHandler_1.transactionStatus.Pending,
        transactionHandler_1.transactionStatus.Processing,
        transactionHandler_1.transactionStatus.Transcribing,
        transactionHandler_1.transactionStatus.Succeess,
        transactionHandler_1.transactionStatus.Error,
        transactionHandler_1.transactionStatus.Cancelled
    ]).default(transactionHandler_1.transactionStatus.NotStarted),
    episode_guid: zod_1.z.string().uuid(),
    podcast_id: zod_1.z.string(),
    path_to_s3: zod_1.z.string().optional(),
    chunk_count: zod_1.z.number().int().positive().optional(),
    chunks_metadata: zod_1.z.array(exports.AudioChunkSchema).optional(),
    transcription_s3_path: zod_1.z.string().optional(),
    transcription_completed_at: zod_1.z.string().datetime().optional(),
    error_message: zod_1.z.string().optional()
}).passthrough();
//# sourceMappingURL=episode.js.map