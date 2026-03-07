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
exports.PodcastPublishHandler = void 0;
const episode_1 = require("../types/episode");
const transactionHandler_1 = require("../utils/transactionHandler");
const dynamoDBHandler_1 = require("../utils/dynamoDBHandler");
const client_s3_1 = require("@aws-sdk/client-s3");
const nodejs_whisper_1 = require("nodejs-whisper");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const axios_1 = __importDefault(require("axios"));
const fluent_ffmpeg_1 = __importDefault(require("fluent-ffmpeg"));
const s3Client = new client_s3_1.S3Client({});
const episodeDb = new dynamoDBHandler_1.DynamoDBHandler(episode_1.Episode, "PodBlock-Episode");
exports.PodcastPublishHandler = {
    eventType: "Podcast:Published",
    eventSchema: episode_1.Episode,
    handle: async (record) => {
        const episodeData = JSON.parse(record.body);
        const episodeId = episodeData.episode_guid;
        try {
            await episodeDb.write({
                ...episodeData,
                extraction_status: transactionHandler_1.transactionStatus.Pending
            });
            const tempMp3Path = path.join("/tmp", `${episodeId}.mp3`);
            const tempWavPath = path.join("/tmp", `${episodeId}.wav`);
            const response = await (0, axios_1.default)({
                method: 'get',
                url: episodeData.mp3_rss_link,
                responseType: 'stream'
            });
            const writer = fs.createWriteStream(tempMp3Path);
            response.data.pipe(writer);
            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            });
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
            const transcriptionPath = await (0, nodejs_whisper_1.nodewhisper)(tempWavPath, {
                modelName: "base.en",
                removeWavFileAfterTranscription: true,
                whisperOptions: {
                    outputInJson: true
                }
            });
            const transcriptionText = fs.readFileSync(transcriptionPath, 'utf-8');
            const s3KeyPrefix = `${episodeData.podcast_id}/${episodeId}`;
            await s3Client.send(new client_s3_1.PutObjectCommand({
                Bucket: "transcriptions",
                Key: `${s3KeyPrefix}/transcription.txt`,
                Body: transcriptionText
            }));
            await s3Client.send(new client_s3_1.PutObjectCommand({
                Bucket: "transcriptions",
                Key: `${s3KeyPrefix}/audio.mp3`,
                Body: fs.readFileSync(tempMp3Path)
            }));
            const updatedEpisode = {
                ...episodeData,
                extraction_status: transactionHandler_1.transactionStatus.Pending,
                path_to_s3: s3KeyPrefix
            };
            await episodeDb.write(updatedEpisode);
            if (fs.existsSync(tempMp3Path))
                fs.unlinkSync(tempMp3Path);
            if (fs.existsSync(tempWavPath))
                fs.unlinkSync(tempWavPath);
            if (fs.existsSync(transcriptionPath))
                fs.unlinkSync(transcriptionPath);
            return { id: episodeId, status: transactionHandler_1.transactionStatus.Succeess };
        }
        catch (error) {
            console.error("Error in PodcastPublishHandler:", error);
            try {
                await episodeDb.write({
                    ...episodeData,
                    extraction_status: transactionHandler_1.transactionStatus.Error
                });
            }
            catch (dbError) {
                console.error("Failed to update error status in DynamoDB:", dbError);
            }
            return { id: episodeId, status: transactionHandler_1.transactionStatus.Error };
        }
    }
};
//# sourceMappingURL=podcastPublish.handler.js.map