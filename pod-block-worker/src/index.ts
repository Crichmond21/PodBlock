import { APIGatewayProxyEventV2, SQSEvent } from "aws-lambda";
import { TransactionHandler } from "./utils/transactionHandler";
import { PodcastPublishHandler } from "./transactionHandlers/podcastPublish.handler";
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

    // Podcast:Published -> Add to DB and start Speak to Text Extraction
    transactionHandler.register(PodcastPublishHandler)
  }

  return transactionHandler.handle(event);
};

module.exports = {
  podcastService,
  producer,
  consumer,
};
