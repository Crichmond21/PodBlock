import { SQSEvent } from "aws-lambda";
import { PodcastChunkTranscribeHandler } from "../transactionHandlers/podcastChunkTranscribe.handler";
import { PodcastExtractAdsHandler } from "../transactionHandlers/podcastExtractAds.handler";
import { PodcastMergeTranscribeHandler } from "../transactionHandlers/podcastMergeTranscribe.handler";
import { PodcastPipelineHandler } from "../transactionHandlers/podcastPipeline.handler";
import { PodcastRemoveAdsHandler } from "../transactionHandlers/podcastRemoveAds.handler";
import { TransactionHandler } from "../utils/transactionHandler";

let transactionHandler: TransactionHandler;

export const handler = async (event: SQSEvent) => {
    if (!transactionHandler) {
        transactionHandler = new TransactionHandler();

        transactionHandler.register(PodcastPipelineHandler);
        transactionHandler.register(PodcastChunkTranscribeHandler);
        transactionHandler.register(PodcastMergeTranscribeHandler);
        transactionHandler.register(PodcastExtractAdsHandler);
        transactionHandler.register(PodcastRemoveAdsHandler);
    }

    return transactionHandler.handle(event);
};
