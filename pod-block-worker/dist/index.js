"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const transactionHandler_1 = require("./utils/transactionHandler");
const podcastPublish_handler_1 = require("./transactionHandlers/podcastPublish.handler");
const restHandler_1 = require("./utils/restHandler");
const podcast_handler_1 = require("./restHandlers/podcast.handler");
const producer_handler_1 = require("./restHandlers/producer.handler");
let transactionHandler;
let podcastRestHandler;
let producerRestHandler;
const podcastService = async (event) => {
    if (!podcastRestHandler) {
        podcastRestHandler = new restHandler_1.RestHandler();
        podcastRestHandler.register(podcast_handler_1.PodcastHandler);
    }
    return podcastRestHandler.handle({ method: event.requestContext.http.method, path: event.rawPath }, event.queryStringParameters, event.body ? JSON.parse(event.body) : undefined);
};
const producer = async (event) => {
    if (!producerRestHandler) {
        producerRestHandler = new restHandler_1.RestHandler();
        producerRestHandler.register(producer_handler_1.ProducerHandler);
    }
    return producerRestHandler.handle({ method: event.requestContext.http.method, path: event.rawPath }, event.queryStringParameters, event.body ? JSON.parse(event.body) : undefined);
};
const consumer = async (event) => {
    if (!transactionHandler) {
        transactionHandler = new transactionHandler_1.TransactionHandler();
        transactionHandler.register(podcastPublish_handler_1.PodcastPublishHandler);
    }
    return transactionHandler.handle(event);
};
module.exports = {
    podcastService,
    producer,
    consumer,
};
//# sourceMappingURL=index.js.map