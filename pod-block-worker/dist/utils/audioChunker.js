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
exports.chunkWavFile = chunkWavFile;
exports.extractWavChunk = extractWavChunk;
exports.mergeTranscriptions = mergeTranscriptions;
const fs = __importStar(require("fs"));
async function chunkWavFile(wavFilePath, episodeId, podcastId, targetChunkSizeMB = 10) {
    const CHUNK_SIZE_BYTES = targetChunkSizeMB * 1024 * 1024;
    const fileStats = fs.statSync(wavFilePath);
    const totalSize = fileStats.size;
    const wavHeader = Buffer.alloc(44);
    const fd = fs.openSync(wavFilePath, 'r');
    fs.readSync(fd, wavHeader, 0, 44, 0);
    const sampleRate = wavHeader.readUInt32LE(24);
    const blockAlign = wavHeader.readUInt16LE(32);
    const audioDataStartByte = 44;
    const chunks = [];
    let currentByte = audioDataStartByte;
    let chunkIndex = 0;
    while (currentByte < totalSize) {
        let chunkEndByte = Math.min(currentByte + CHUNK_SIZE_BYTES, totalSize);
        const bytesFromAudioStart = chunkEndByte - audioDataStartByte;
        const alignedEndByte = audioDataStartByte +
            Math.floor(bytesFromAudioStart / blockAlign) * blockAlign;
        chunkEndByte = Math.min(alignedEndByte, totalSize);
        if (chunkEndByte <= currentByte) {
            chunkEndByte = totalSize;
        }
        const chunkAudioBytes = chunkEndByte - audioDataStartByte;
        const bytesPerSecond = sampleRate * blockAlign;
        const durationSeconds = chunkAudioBytes / bytesPerSecond;
        const chunk = {
            chunkIndex,
            s3Key: `${podcastId}/${episodeId}/chunks/chunk_${chunkIndex}.wav`,
            startByte: currentByte,
            endByte: chunkEndByte,
            durationSeconds
        };
        chunks.push(chunk);
        currentByte = chunkEndByte;
        chunkIndex++;
    }
    fs.closeSync(fd);
    return {
        totalChunks: chunks.length,
        totalSize,
        chunks
    };
}
async function extractWavChunk(sourcePath, outputPath, startByte, endByte) {
    const wavHeader = Buffer.alloc(44);
    const fd = fs.openSync(sourcePath, 'r');
    fs.readSync(fd, wavHeader, 0, 44, 0);
    const chunkSize = endByte - startByte;
    const chunkData = Buffer.alloc(chunkSize);
    fs.readSync(fd, chunkData, 0, chunkSize, startByte);
    fs.closeSync(fd);
    const newFileSize = 44 + chunkSize - 8;
    const newSubChunk2Size = chunkSize;
    const newHeader = Buffer.from(wavHeader);
    newHeader.writeUInt32LE(newFileSize, 4);
    newHeader.writeUInt32LE(newSubChunk2Size, 40);
    const outputFd = fs.openSync(outputPath, 'w');
    fs.writeSync(outputFd, newHeader);
    fs.writeSync(outputFd, chunkData);
    fs.closeSync(outputFd);
}
function mergeTranscriptions(transcriptionJsons) {
    let mergedText = '';
    const mergedSegments = [];
    let segmentOffset = 0;
    for (const transcription of transcriptionJsons) {
        if (mergedText && transcription.text) {
            mergedText += ' ';
        }
        mergedText += transcription.text;
        if (transcription.segments) {
            const offsetSegments = transcription.segments.map(seg => ({
                ...seg,
                id: seg.id + segmentOffset,
                start: seg.start + segmentOffset,
                end: seg.end + segmentOffset
            }));
            mergedSegments.push(...offsetSegments);
            segmentOffset += transcription.segments.length;
        }
    }
    return {
        text: mergedText,
        segments: mergedSegments.length > 0 ? mergedSegments : undefined
    };
}
//# sourceMappingURL=audioChunker.js.map