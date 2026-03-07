import * as fs from "fs";
import * as path from "path";

export interface AudioChunk {
    chunkIndex: number;
    s3Key: string;
    startByte: number;
    endByte: number;
    durationSeconds?: number;
}

export interface ChunkingResult {
    totalChunks: number;
    totalSize: number;
    chunks: AudioChunk[];
}

/**
 * Chunks a WAV file into 10MB segments and uploads to S3
 * Returns metadata about chunks for parallel transcription
 */
export async function chunkWavFile(
    wavFilePath: string,
    episodeId: string,
    podcastId: string,
    targetChunkSizeMB: number = 10
): Promise<ChunkingResult> {
    const CHUNK_SIZE_BYTES = targetChunkSizeMB * 1024 * 1024;
    
    // Get file stats
    const fileStats = fs.statSync(wavFilePath);
    const totalSize = fileStats.size;
    
    // Read WAV header (first 44 bytes for standard WAV)
    const wavHeader = Buffer.alloc(44);
    const fd = fs.openSync(wavFilePath, 'r');
    fs.readSync(fd, wavHeader, 0, 44, 0);
    
    // Extract audio metadata from WAV header
    // Byte offset 24-27: sample rate (little-endian)
    // Byte offset 32-33: block align (bytes per sample)
    const sampleRate = wavHeader.readUInt32LE(24);
    const blockAlign = wavHeader.readUInt16LE(32);
    const audioDataStartByte = 44; // Standard WAV header size
    
    const chunks: AudioChunk[] = [];
    let currentByte = audioDataStartByte;
    let chunkIndex = 0;
    
    while (currentByte < totalSize) {
        // Calculate aligned chunk boundaries to avoid cutting in the middle of samples
        let chunkEndByte = Math.min(currentByte + CHUNK_SIZE_BYTES, totalSize);
        
        // Align to block boundary (sample boundary)
        const bytesFromAudioStart = chunkEndByte - audioDataStartByte;
        const alignedEndByte = audioDataStartByte + 
            Math.floor(bytesFromAudioStart / blockAlign) * blockAlign;
        chunkEndByte = Math.min(alignedEndByte, totalSize);
        
        if (chunkEndByte <= currentByte) {
            chunkEndByte = totalSize;
        }
        
        // Calculate duration in seconds
        const chunkAudioBytes = chunkEndByte - audioDataStartByte;
        const bytesPerSecond = sampleRate * blockAlign;
        const durationSeconds = chunkAudioBytes / bytesPerSecond;
        
        const chunk: AudioChunk = {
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

/**
 * Extracts a single chunk from a WAV file and saves it
 */
export async function extractWavChunk(
    sourcePath: string,
    outputPath: string,
    startByte: number,
    endByte: number
): Promise<void> {
    // Read WAV header (first 44 bytes)
    const wavHeader = Buffer.alloc(44);
    const fd = fs.openSync(sourcePath, 'r');
    fs.readSync(fd, wavHeader, 0, 44, 0);
    
    // Read chunk data
    const chunkSize = endByte - startByte;
    const chunkData = Buffer.alloc(chunkSize);
    fs.readSync(fd, chunkData, 0, chunkSize, startByte);
    fs.closeSync(fd);
    
    // Update WAV header with new file size
    const newFileSize = 44 + chunkSize - 8; // Total size - 8 bytes for RIFF header
    const newSubChunk2Size = chunkSize;
    
    const newHeader = Buffer.from(wavHeader);
    newHeader.writeUInt32LE(newFileSize, 4);
    newHeader.writeUInt32LE(newSubChunk2Size, 40);
    
    // Write new WAV file
    const outputFd = fs.openSync(outputPath, 'w');
    fs.writeSync(outputFd, newHeader);
    fs.writeSync(outputFd, chunkData);
    fs.closeSync(outputFd);
}

/**
 * Merges multiple transcription results from chunks
 * Assumes transcriptions are in JSON format from nodejs-whisper
 */
export function mergeTranscriptions(
    transcriptionJsons: Array<{ text: string; segments?: any[] }>
): { text: string; segments?: any[] } {
    let mergedText = '';
    const mergedSegments: any[] = [];
    let segmentOffset = 0;
    
    for (const transcription of transcriptionJsons) {
        // Concatenate text with space
        if (mergedText && transcription.text) {
            mergedText += ' ';
        }
        mergedText += transcription.text;
        
        // Merge segments if available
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
