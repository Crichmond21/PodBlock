import { APIGatewayProxyEventV2, SQSEvent } from "aws-lambda";
import { TransactionHandler } from "./utils/transactionHandler";
import { PodcastPipelineHandler } from "./transactionHandlers/podcastPipeline.handler";
import { PodcastChunkTranscribeHandler } from "./transactionHandlers/podcastChunkTranscribe.handler";
import { PodcastMergeTranscribeHandler } from "./transactionHandlers/podcastMergeTranscribe.handler";
import { PodcastExtractAdsHandler } from "./transactionHandlers/podcastExtractAds.handler";
import { PodcastRemoveAdsHandler } from "./transactionHandlers/podcastRemoveAds.handler";
import { RestHandler } from "./utils/restHandler";
import { PodcastHandler } from "./restHandlers/podcast.handler";
import { ProducerHandler } from "./restHandlers/producer.handler";
 
let transactionHandler: TransactionHandler;
let podcastRestHandler: RestHandler;
let producerRestHandler: RestHandler;

const podcastService = async (event: APIGatewayProxyEventV2) => {
  if (!podcastRestHandler) {
    podcastRestHandler = new RestHandler();

    podcastRestHandler.register(PodcastHandler)
  }

  return podcastRestHandler.handle({ method: event.requestContext.http.method, path: event.rawPath }, event.queryStringParameters, event.body ? JSON.parse(event.body) : undefined)
}

const producer = async (event: APIGatewayProxyEventV2) => {
  if (!producerRestHandler) {
    producerRestHandler = new RestHandler();

    producerRestHandler.register(ProducerHandler);
  }

  return producerRestHandler.handle({ method: event.requestContext.http.method, path: event.rawPath }, event.queryStringParameters, event.body ? JSON.parse(event.body) : undefined)
};

const consumer = async (event: SQSEvent) => {
  if (!transactionHandler) {
    transactionHandler = new TransactionHandler();

    // Podcast:Published -> Download, convert, and chunk audio
    transactionHandler.register(PodcastPipelineHandler);
    
    // Podcast:ChunkTranscription -> Transcribe individual chunks
    transactionHandler.register(PodcastChunkTranscribeHandler);
    
    // Podcast:MergeTranscription -> Merge chunk transcriptions into final output
    transactionHandler.register(PodcastMergeTranscribeHandler);

    // Podcast:ExtractAds -> Identify ad intervals using Bedrock
    transactionHandler.register(PodcastExtractAdsHandler);

    // Podcast:RemoveAds -> Cut ad intervals and stitch clean audio
    transactionHandler.register(PodcastRemoveAdsHandler);
  }

  return transactionHandler.handle(event);
};

module.exports = {
  podcastService,
  producer,
  consumer,
};
