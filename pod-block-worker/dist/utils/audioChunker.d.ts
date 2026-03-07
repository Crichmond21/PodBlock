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
export declare function chunkWavFile(wavFilePath: string, episodeId: string, podcastId: string, targetChunkSizeMB?: number): Promise<ChunkingResult>;
export declare function extractWavChunk(sourcePath: string, outputPath: string, startByte: number, endByte: number): Promise<void>;
export declare function mergeTranscriptions(transcriptionJsons: Array<{
    text: string;
    segments?: any[];
}>): {
    text: string;
    segments?: any[];
};
//# sourceMappingURL=audioChunker.d.ts.map