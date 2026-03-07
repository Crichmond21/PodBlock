export interface MergeTranscriptionInput {
    episodeId: string;
    podcastId: string;
    s3KeyPrefix: string;
    chunks: Array<{
        chunkIndex: number;
        s3Key: string;
    }>;
    totalChunks: number;
}
export interface MergeTranscriptionOutput {
    episodeId: string;
    podcastId: string;
    s3KeyPrefix: string;
    finalTranscriptionKey: string;
    transcriptionPreview: string;
    totalChunks: number;
}
export declare const mergeChunkTranscriptions: (input: MergeTranscriptionInput) => Promise<MergeTranscriptionOutput>;
export declare const handler: (event: MergeTranscriptionInput) => Promise<MergeTranscriptionOutput>;
//# sourceMappingURL=podcastMergeTranscribe.handler.d.ts.map