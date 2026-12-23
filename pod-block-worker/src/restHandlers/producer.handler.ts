import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { apiCallHandler } from "../utils/restHandler";
import { PodcastPipelineHandler } from "../transactionHandlers/podcastPipeline.handler";
import { PodcastExtractAdsHandler } from "../transactionHandlers/podcastExtractAds.handler";
import { PodcastRemoveAdsHandler } from "../transactionHandlers/podcastRemoveAds.handler";
import { sqsHandler } from "../utils/transactionHandler";

const sqs = new SQSClient();

// List of all transaction handlers to support event lookup
const transactionHandlers: sqsHandler[] = [
    PodcastPipelineHandler,
    PodcastExtractAdsHandler,
    PodcastRemoveAdsHandler
];

export const ProducerHandler: apiCallHandler = {
    path: '/produce',
    method: "POST",
    handle: async (queryParams, requestBody) => {
        try {
            const body = requestBody as { eventType: string, eventBody: any };
            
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

            await sqs.send(new SendMessageCommand({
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
        } catch (error) {
            console.error("Error in ProducerHandler:", error);
            return {
                statusCode: 500,
                body: JSON.stringify({ message: "Internal Server Error" })
            };
        }
    }
}
