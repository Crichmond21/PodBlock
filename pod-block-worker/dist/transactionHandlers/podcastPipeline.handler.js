"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PodcastPipelineHandler = void 0;
const episode_1 = require("../types/episode");
const transactionHandler_1 = require("../utils/transactionHandler");
const dynamoDBHandler_1 = require("../utils/dynamoDBHandler");
const client_s3_1 = require("@aws-sdk/client-s3");
const client_sfn_1 = require("@aws-sdk/client-sfn");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const axios_1 = __importDefault(require("axios"));
const fluent_ffmpeg_1 = __importDefault(require("fluent-ffmpeg"));
const ffmpeg_static_1 = __importDefault(require("ffmpeg-static"));
const audioChunker_1 = require("../utils/audioChunker");
const s3Client = new client_s3_1.S3Client({});
const sfnClient = new client_sfn_1.SFNClient({});
const episodeDb = new dynamoDBHandler_1.DynamoDBHandler(episode_1.Episode, "PodBlock-Episode");
if (ffmpeg_static_1.default) {
    fluent_ffmpeg_1.default.setFfmpegPath(ffmpeg_static_1.default);
}
const PodcastPipelineHandlerDef = {
    eventType: "Podcast:Published",
    eventSchema: episode_1.Episode,
    handle: async (record) => {
        const episodeData = JSON.parse(record.body);
        const episodeId = episodeData.episode_guid;
        const podcastId = episodeData.podcast_id;
        let pipelineResult = null;
        try {
            await episodeDb.write({
                ...episodeData,
                extraction_status: transactionHandler_1.transactionStatus.Processing
            });
            const s3KeyPrefix = `${podcastId}/${episodeId}`;
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);
            console.log(`[${episodeId}] Starting pipeline: download → convert → chunk`);
            console.log(`[${episodeId}] Downloading MP3 from ${episodeData.mp3_rss_link}`);
            const response = await (0, axios_1.default)({
                method: 'get',
                url: episodeData.mp3_rss_link,
                responseType: 'stream',
                timeout: 300000
            });
            const writer = fs.createWriteStream(tempMp3Path);
            response.data.pipe(writer);
            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            });
            const mp3Stats = fs.statSync(tempMp3Path);
            console.log(`[${episodeId}] Downloaded MP3: ${(mp3Stats.size / 1024 / 1024).toFixed(2)}MB`);
            console.log(`[${episodeId}] Converting MP3 to WAV`);
            await new Promise((resolve, reject) => {
                (0, fluent_ffmpeg_1.default)(tempMp3Path)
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
            console.log(`[${episodeId}] Uploading MP3 to S3`);
            await s3Client.send(new client_s3_1.PutObjectCommand({
                Bucket: "pod-block-transcription-assets",
                Key: `${s3KeyPrefix}/audio.mp3`,
                Body: fs.readFileSync(tempMp3Path)
            }));
            console.log(`[${episodeId}] Chunking WAV file`);
            const chunkingResult = await (0, audioChunker_1.chunkWavFile)(tempWavPath, episodeId, podcastId, 10);
            console.log(`[${episodeId}] Created ${chunkingResult.totalChunks} chunks`);
            console.log(`[${episodeId}] Uploading chunks to S3`);
            for (const chunk of chunkingResult.chunks) {
                const chunkPath = path.join("/tmp", `chunk_${chunk.chunkIndex}.wav`);
                await (0, audioChunker_1.extractWavChunk)(tempWavPath, chunkPath, chunk.startByte, chunk.endByte);
                const chunkData = fs.readFileSync(chunkPath);
                await s3Client.send(new client_s3_1.PutObjectCommand({
                    Bucket: "pod-block-transcription-assets",
                    Key: chunk.s3Key,
                    Body: chunkData
                }));
                if (fs.existsSync(chunkPath))
                    fs.unlinkSync(chunkPath);
                console.log(`[${episodeId}] Uploaded chunk ${chunk.chunkIndex + 1}/${chunkingResult.totalChunks}`);
            }
            pipelineResult = {
                episodeId,
                podcastId,
                s3KeyPrefix,
                chunks: chunkingResult.chunks,
                totalChunks: chunkingResult.totalChunks
            };
            await episodeDb.write({
                ...episodeData,
                extraction_status: transactionHandler_1.transactionStatus.Transcribing,
                path_to_s3: s3KeyPrefix,
                chunk_count: chunkingResult.totalChunks,
                chunks_metadata: chunkingResult.chunks
            });
            const stateMachineArn = process.env.TRANSCRIPTION_STATE_MACHINE_ARN;
            if (!stateMachineArn) {
                throw new Error("TRANSCRIPTION_STATE_MACHINE_ARN environment variable not set");
            }
            console.log(`[${episodeId}] Starting Step Functions execution`);
            await sfnClient.send(new client_sfn_1.StartExecutionCommand({
                stateMachineArn,
                input: JSON.stringify(pipelineResult),
                name: `transcribe-${episodeId}-${Date.now()}`
            }));
            console.log(`[${episodeId}] Pipeline completed successfully`);
            return { id: episodeId, status: transactionHandler_1.transactionStatus.Transcribing };
        }
        catch (error) {
            console.error(`[${episodeId}] Error in PodcastPipelineHandler:`, error);
            try {
                await episodeDb.write({
                    ...episodeData,
                    extraction_status: transactionHandler_1.transactionStatus.Error,
                    error_message: error instanceof Error ? error.message : String(error)
                });
            }
            catch (dbError) {
                console.error(`[${episodeId}] Failed to update error status in DynamoDB:`, dbError);
            }
            return { id: episodeId, status: transactionHandler_1.transactionStatus.Error };
        }
        finally {
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);
            if (fs.existsSync(tempMp3Path))
                fs.unlinkSync(tempMp3Path);
            if (fs.existsSync(tempWavPath))
                fs.unlinkSync(tempWavPath);
        }
    }
};
exports.PodcastPipelineHandler = PodcastPipelineHandlerDef;
//# sourceMappingURL=podcastPipeline.handler.js.map