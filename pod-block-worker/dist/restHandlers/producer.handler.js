"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProducerHandler = void 0;
const client_sqs_1 = require("@aws-sdk/client-sqs");
const podcastPublish_handler_1 = require("../transactionHandlers/podcastPublish.handler");
const sqs = new client_sqs_1.SQSClient();
const transactionHandlers = [
    podcastPublish_handler_1.PodcastPublishHandler
];
exports.ProducerHandler = {
    path: '/produce',
    method: "POST",
    handle: async (queryParams, requestBody) => {
        try {
            const body = requestBody;
            if (!body || !body.eventType || !body.eventBody) {
                return {
                    statusCode: 400,
                    body: JSON.stringify({ message: "Invalid request body. Expected eventType and eventBody." })
                };
            }
            const handler = transactionHandlers.find(h => h.eventType === body.eventType);
            if (!handler) {
                return {
                    statusCode: 400,
                    body: JSON.stringify({ message: `Unsupported eventType: ${body.eventType}` })
                };
            }
            const result = handler.eventSchema.safeParse(body.eventBody);
            if (!result.success) {
                return {
                    statusCode: 400,
                    body: JSON.stringify({
                        message: "Invalid eventBody",
                        errors: result.error.issues
                    })
                };
            }
            await sqs.send(new client_sqs_1.SendMessageCommand({
                QueueUrl: process.env.QUEUE_URL,
                MessageBody: JSON.stringify(result.data),
                MessageAttributes: {
                    eventType: {
                        StringValue: body.eventType,
                        DataType: "String",
                    },
                },
            }));
            return {
                statusCode: 200,
                body: JSON.stringify({ message: "Message accepted!" })
            };
        }
        catch (error) {
            console.error("Error in ProducerHandler:", error);
            return {
                statusCode: 500,
                body: JSON.stringify({ message: "Internal Server Error" })
            };
        }
    }
};
//# sourceMappingURL=producer.handler.js.map