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
Object.defineProperty(exports, "__esModule", { value: true });
exports.handler = exports.transcribeChunk = void 0;
const client_s3_1 = require("@aws-sdk/client-s3");
const nodejs_whisper_1 = require("nodejs-whisper");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const s3Client = new client_s3_1.S3Client({});
const transcribeChunk = async (input) => {
    const { episodeId, podcastId, chunkIndex, s3Key, totalChunks } = input;
    const tempWavPath = path.join("/tmp", `chunk_${chunkIndex}.wav`);
    const transcriptionDir = path.join("/tmp", `transcription_${chunkIndex}`);
    try {
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription (${chunkIndex + 1}/${totalChunks})`);
        if (!fs.existsSync(transcriptionDir)) {
            fs.mkdirSync(transcriptionDir, { recursive: true });
        }
        console.log(`[${episodeId}:chunk${chunkIndex}] Downloading chunk from S3: ${s3Key}`);
        const getObjectResponse = await s3Client.send(new client_s3_1.GetObjectCommand({
            Bucket: "pod-block-transcription-assets",
            Key: s3Key
        }));
        const chunks = [];
        const stream = getObjectResponse.Body;
        await new Promise((resolve, reject) => {
            stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            stream.on('error', reject);
            stream.on('end', resolve);
        });
        const wavBuffer = Buffer.concat(chunks);
        fs.writeFileSync(tempWavPath, wavBuffer);
        console.log(`[${episodeId}:chunk${chunkIndex}] Downloaded chunk: ${(wavBuffer.length / 1024 / 1024).toFixed(2)}MB`);
        console.log(`[${episodeId}:chunk${chunkIndex}] Starting transcription with base.en model`);
        const transcriptionPath = await (0, nodejs_whisper_1.nodewhisper)(tempWavPath, {
            modelName: "base.en",
            removeWavFileAfterTranscription: false,
            whisperOptions: {
                outputInJson: true
            }
        });
        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription completed`);
        const transcriptionText = fs.readFileSync(transcriptionPath, 'utf-8');
        const transcriptionJson = JSON.parse(transcriptionText);
        console.log(`[${episodeId}:chunk${chunkIndex}] Transcription text length: ${transcriptionJson.text.length} characters`);
        const transcriptionS3Key = `${podcastId}/${episodeId}/transcriptions/chunk_${chunkIndex}.json`;
        console.log(`[${episodeId}:chunk${chunkIndex}] Uploading transcription to S3: ${transcriptionS3Key}`);
        await s3Client.send(new client_s3_1.PutObjectCommand({
            Bucket: "pod-block-transcription-assets",
            Key: transcriptionS3Key,
            Body: transcriptionText,
            ContentType: "application/json"
        }));
        console.log(`[${episodeId}:chunk${chunkIndex}] Chunk transcription completed successfully`);
        return {
            episodeId,
            chunkIndex,
            totalChunks,
            transcriptionS3Key,
            transcriptionJson
        };
    }
    catch (error) {
        console.error(`[${episodeId}:chunk${chunkIndex}] Error transcribing chunk:`, error);
        throw error;
    }
    finally {
        if (fs.existsSync(tempWavPath))
            fs.unlinkSync(tempWavPath);
        if (fs.existsSync(transcriptionDir)) {
            fs.rmSync(transcriptionDir, { recursive: true, force: true });
        }
    }
};
exports.transcribeChunk = transcribeChunk;
const handler = async (event) => {
    return (0, exports.transcribeChunk)(event);
};
exports.handler = handler;
//# sourceMappingURL=podcastChunkTranscribe.handler.js.map