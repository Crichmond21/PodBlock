export interface ChunkTranscriptionInput {
    episodeId: string;
    podcastId: string;
    chunkIndex: number;
    s3Key: string;
    totalChunks: number;
}
export interface ChunkTranscriptionOutput {
    episodeId: string;
    chunkIndex: number;
    totalChunks: number;
    transcriptionS3Key: string;
    transcriptionJson: {
        text: string;
        segments?: any[];
    };
}
export declare const transcribeChunk: (input: ChunkTranscriptionInput) => Promise<ChunkTranscriptionOutput>;
export declare const handler: (event: ChunkTranscriptionInput) => Promise<ChunkTranscriptionOutput>;
//# sourceMappingURL=podcastChunkTranscribe.handler.d.ts.map