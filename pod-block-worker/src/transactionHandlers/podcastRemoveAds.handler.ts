import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SQSRecord } from "aws-lambda";
import * as fs from "fs";
import * as path from "path";
import { Readable } from "stream";
import * as z from "zod";
import {
    AdInterval,
    AdIntervalSchema,
    AudioKeepSegment,
    Episode,
} from "../types/episode";
import {
    computeKeepSegments,
    probeAudioDurationSeconds,
    snapAdIntervalsToSilence,
    SpeechSegmentBound,
    stitchCleanAudio,
} from "../utils/audioStitcher";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { sqsHandler, transactionStatus } from "../utils/transactionHandler";

const s3Client = new S3Client({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");
const ASSETS_BUCKET = "pod-block-transcription-assets";

export const RemoveAdsSchema = z.object({
    episodeId: z.string(),
    podcastId: z.string(),
    s3KeyPrefix: z.string(),
    audioS3Key: z.string().optional(),
    adIntervalsS3Key: z.string().optional(),
    adIntervals: z.array(AdIntervalSchema).optional(),
});

export type RemoveAdsInput = z.infer<typeof RemoveAdsSchema>;

export interface RemoveAdsOutput {
    episodeId: string;
    podcastId: string;
    cleanAudioS3Key: string;
    originalDurationSeconds: number;
    cleanDurationSeconds: number;
    adsRemovedSeconds: number;
    keptSegments: AudioKeepSegment[];
}

async function downloadS3ToFile(key: string, destPath: string): Promise<void> {
    const response = await s3Client.send(
        new GetObjectCommand({
            Bucket: ASSETS_BUCKET,
            Key: key,
        })
    );

    const stream = response.Body as Readable;
    const writer = fs.createWriteStream(destPath);

    await new Promise<void>((resolve, reject) => {
        stream.on("error", reject);
        writer.on("error", reject);
        writer.on("finish", resolve);
        stream.pipe(writer);
    });
}

async function readS3Json(key: string): Promise<any> {
    const response = await s3Client.send(
        new GetObjectCommand({
            Bucket: ASSETS_BUCKET,
            Key: key,
        })
    );

    const chunks: string[] = [];
    const stream = response.Body as Readable;
    await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk) => chunks.push(chunk.toString("utf-8")));
        stream.on("error", reject);
        stream.on("end", resolve);
    });

    return JSON.parse(chunks.join(""));
}

/**
 * Downloads the original episode MP3, cuts out extracted ad intervals,
 * stitches the remaining segments together via ffmpeg, and uploads `clean_audio.mp3` to S3.
 * Triggered via SQS event "Podcast:RemoveAds".
 */
export const removeEpisodeAds = async (
    input: RemoveAdsInput
): Promise<RemoveAdsOutput> => {
    const { episodeId, podcastId, s3KeyPrefix } = input;
    const audioS3Key = input.audioS3Key ?? `${s3KeyPrefix}/audio.mp3`;
    const adIntervalsS3Key =
        input.adIntervalsS3Key ?? `${s3KeyPrefix}/ad_intervals.json`;

    const tempInputPath = path.join("/tmp", `${episodeId}_input.mp3`);
    const tempOutputPath = path.join("/tmp", `${episodeId}_clean.mp3`);

    try {
        console.log(`[${episodeId}] Starting ad removal & audio stitching`);

        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.RemovingAds,
                updated_at: new Date().toISOString(),
            }
        );

        let adIntervals: AdInterval[];
        if (input.adIntervals) {
            adIntervals = input.adIntervals;
        } else {
            const adFile = await readS3Json(adIntervalsS3Key);
            adIntervals = z.array(AdIntervalSchema).parse(adFile.ad_intervals);
        }

        console.log(
            `[${episodeId}] Downloading ${audioS3Key} (${adIntervals.length} ad interval(s) to cut)`
        );
        await downloadS3ToFile(audioS3Key, tempInputPath);

        const originalDurationSeconds = await probeAudioDurationSeconds(tempInputPath);
        const minConfidence =
            (process.env.AD_REMOVAL_MIN_CONFIDENCE as
                | "high"
                | "medium"
                | "low"
                | undefined) ?? "low";

        let speechSegments: SpeechSegmentBound[] | undefined;
        try {
            const transcription = await readS3Json(`${s3KeyPrefix}/transcription.json`);
            if (Array.isArray(transcription?.segments)) {
                speechSegments = transcription.segments
                    .filter(
                        (s: any) =>
                            typeof s?.start === "number" &&
                            typeof s?.end === "number"
                    )
                    .map((s: any) => ({
                        start: s.start,
                        end: s.end,
                        text: typeof s.text === "string" ? s.text : undefined,
                    }));
            }
        } catch {
            // Optional: fall back cleanly to standard silence snapping if transcript is unavailable
        }

        const snappedIntervals = await snapAdIntervalsToSilence(
            tempInputPath,
            originalDurationSeconds,
            adIntervals,
            { minConfidence, speechSegments }
        );

        const { keepSegments, keptDurationSeconds, removedDurationSeconds } =
            computeKeepSegments(originalDurationSeconds, snappedIntervals, {
                minConfidence,
            });

        console.log(
            `[${episodeId}] Stitching ${keepSegments.length} segment(s): keeping ${keptDurationSeconds}s, removing ${removedDurationSeconds}s of ${originalDurationSeconds}s`
        );

        await stitchCleanAudio(
            tempInputPath,
            tempOutputPath,
            keepSegments,
            originalDurationSeconds
        );

        const actualCleanDuration = await probeAudioDurationSeconds(tempOutputPath);
        const outputStats = fs.statSync(tempOutputPath);
        const cleanAudioS3Key = `${s3KeyPrefix}/clean_audio.mp3`;

        console.log(
            `[${episodeId}] Uploading ${cleanAudioS3Key} (${(outputStats.size / 1024 / 1024).toFixed(2)}MB, ${actualCleanDuration}s)`
        );

        await s3Client.send(
            new PutObjectCommand({
                Bucket: ASSETS_BUCKET,
                Key: cleanAudioS3Key,
                Body: fs.createReadStream(tempOutputPath),
                ContentLength: outputStats.size,
                ContentType: "audio/mpeg",
            })
        );

        const now = new Date().toISOString();
        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.Completed,
                clean_audio_s3_path: cleanAudioS3Key,
                clean_audio_duration_seconds: actualCleanDuration,
                ads_removed_seconds: removedDurationSeconds,
                kept_audio_segments: keepSegments,
                ad_removal_completed_at: now,
                updated_at: now,
            },
            ["error_message"]
        );

        console.log(`[${episodeId}] Ad removal & audio stitching completed successfully`);

        return {
            episodeId,
            podcastId,
            cleanAudioS3Key,
            originalDurationSeconds,
            cleanDurationSeconds: actualCleanDuration,
            adsRemovedSeconds: removedDurationSeconds,
            keptSegments: keepSegments,
        };
    } catch (error) {
        console.error(`[${episodeId}] Error removing ads from audio:`, error);
        try {
            await episodeDb.updateFields(
                { episode_guid: episodeId },
                {
                    extraction_status: transactionStatus.Error,
                    error_message:
                        error instanceof Error ? error.message : String(error),
                    updated_at: new Date().toISOString(),
                }
            );
        } catch (dbError) {
            console.error(
                `[${episodeId}] Failed to update error status in DynamoDB:`,
                dbError
            );
        }
        throw error;
    } finally {
        if (fs.existsSync(tempInputPath)) fs.unlinkSync(tempInputPath);
        if (fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
    }
};

const PodcastRemoveAdsHandlerDef: sqsHandler = {
    eventType: "Podcast:RemoveAds",
    eventSchema: RemoveAdsSchema,
    handle: async (record: SQSRecord) => {
        const input = RemoveAdsSchema.parse(JSON.parse(record.body));
        const { episodeId } = input;

        await removeEpisodeAds(input);
        return { id: episodeId, status: transactionStatus.Completed };
    },
};

export const PodcastRemoveAdsHandler = PodcastRemoveAdsHandlerDef;
