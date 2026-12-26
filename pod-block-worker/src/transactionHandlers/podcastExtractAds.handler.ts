import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SQSRecord } from "aws-lambda";
import { Readable } from "stream";
import * as z from "zod";
import { AdInterval, Episode } from "../types/episode";
import {
    AdExtractionUsage,
    extractAdIntervals,
} from "../utils/adExtractor";
import { normalizeWhisperOutput } from "../utils/audioChunker";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { sqsHandler, transactionStatus } from "../utils/transactionHandler";

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});
const episodeDb = new DynamoDBHandler(Episode, "PodBlock-Episode");
const ASSETS_BUCKET = "pod-block-transcription-assets";

export const ExtractAdsSchema = z.object({
    episodeId: z.string(),
    podcastId: z.string(),
    s3KeyPrefix: z.string(),
    transcriptionS3Key: z.string().optional(),
    durationSeconds: z.number().positive().optional(),
});

export type ExtractAdsInput = z.infer<typeof ExtractAdsSchema>;

export interface ExtractAdsOutput {
    episodeId: string;
    podcastId: string;
    adIntervalsS3Key: string;
    adIntervals: AdInterval[];
    modelId: string;
    windowsProcessed: number;
    usage: AdExtractionUsage;
}

async function readStreamToString(stream: Readable): Promise<string> {
    const chunks: string[] = [];
    await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk) => chunks.push(chunk.toString("utf-8")));
        stream.on("error", reject);
        stream.on("end", resolve);
    });
    return chunks.join("");
}

/**
 * Extracts advertisement intervals from a completed episode transcription using
 * AWS Bedrock Converse with strict schema enforcement and stores them in S3 + DynamoDB.
 * Triggered via SQS event "Podcast:ExtractAds".
 */
export const extractEpisodeAds = async (
    input: ExtractAdsInput
): Promise<ExtractAdsOutput> => {
    const { episodeId, podcastId, s3KeyPrefix, durationSeconds } = input;
    const transcriptionS3Key =
        input.transcriptionS3Key ?? `${s3KeyPrefix}/transcription.json`;

    try {
        console.log(`[${episodeId}] Starting ad extraction from ${transcriptionS3Key}`);

        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.ExtractingAds,
                updated_at: new Date().toISOString(),
            }
        );

        const episode = await episodeDb.read({ episode_guid: episodeId });

        const s3Response = await s3Client.send(
            new GetObjectCommand({
                Bucket: ASSETS_BUCKET,
                Key: transcriptionS3Key,
            })
        );

        const rawJsonText = await readStreamToString(s3Response.Body as Readable);
        const transcription = normalizeWhisperOutput(
            JSON.parse(rawJsonText),
            durationSeconds
        );

        const extractionResult = await extractAdIntervals(transcription, {
            podcastTitle: episode?.podcast_title,
            episodeTitle: episode?.title,
            episodeDescription: episode?.description,
        });

        const completedAt = new Date().toISOString();
        const adIntervalsS3Key = `${s3KeyPrefix}/ad_intervals.json`;

        await s3Client.send(
            new PutObjectCommand({
                Bucket: ASSETS_BUCKET,
                Key: adIntervalsS3Key,
                Body: JSON.stringify(
                    {
                        episodeId,
                        podcastId,
                        modelId: extractionResult.modelId,
                        windowsProcessed: extractionResult.windowsProcessed,
                        usage: extractionResult.usage,
                        extractedAt: completedAt,
                        ad_intervals: extractionResult.ad_intervals,
                    },
                    null,
                    2
                ),
                ContentType: "application/json",
            })
        );

        await episodeDb.updateFields(
            { episode_guid: episodeId },
            {
                extraction_status: transactionStatus.AdsExtracted,
                ad_intervals: extractionResult.ad_intervals,
                ad_extraction_model: extractionResult.modelId,
                ad_intervals_s3_path: adIntervalsS3Key,
                ad_extraction_completed_at: completedAt,
                ad_extraction_usage: extractionResult.usage,
                updated_at: completedAt,
            },
            ["error_message"]
        );

        const queueUrl = process.env.QUEUE_URL;
        if (!queueUrl) {
            throw new Error("QUEUE_URL environment variable not set");
        }

        console.log(`[${episodeId}] Dispatching Podcast:RemoveAds`);
        await sqsClient.send(
            new SendMessageCommand({
                QueueUrl: queueUrl,
                MessageBody: JSON.stringify({
                    episodeId,
                    podcastId,
                    s3KeyPrefix,
                    audioS3Key: `${s3KeyPrefix}/audio.mp3`,
                    adIntervalsS3Key,
                }),
                MessageAttributes: {
                    eventType: {
                        StringValue: "Podcast:RemoveAds",
                        DataType: "String",
                    },
                },
            })
        );

        console.log(
            `[${episodeId}] Ad extraction completed: ${extractionResult.ad_intervals.length} interval(s) found using ${extractionResult.modelId} (tokens in=${extractionResult.usage.inputTokens}, out=${extractionResult.usage.outputTokens})`
        );

        return {
            episodeId,
            podcastId,
            adIntervalsS3Key,
            adIntervals: extractionResult.ad_intervals,
            modelId: extractionResult.modelId,
            windowsProcessed: extractionResult.windowsProcessed,
            usage: extractionResult.usage,
        };
    } catch (error) {
        console.error(`[${episodeId}] Error extracting ads:`, error);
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
    }
};

const PodcastExtractAdsHandlerDef: sqsHandler = {
    eventType: "Podcast:ExtractAds",
    eventSchema: ExtractAdsSchema,
    handle: async (record: SQSRecord) => {
        const input = ExtractAdsSchema.parse(JSON.parse(record.body));
        const { episodeId } = input;

        await extractEpisodeAds(input);
        return { id: episodeId, status: transactionStatus.AdsExtracted };
    },
};

export const PodcastExtractAdsHandler = PodcastExtractAdsHandlerDef;
