"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PodcastHandler = void 0;
const dynamoDBHandler_1 = require("../utils/dynamoDBHandler");
const podcast_1 = require("../types/podcast");
const crypto_1 = require("crypto");
exports.PodcastHandler = {
    path: '/podcast',
    method: "POST",
    handle: async (queryParams, requestBody) => {
        try {
            const podcastData = {
                ...(typeof requestBody === 'object' && requestBody !== null ? requestBody : {}),
                id: (0, crypto_1.randomUUID)()
            };
            const result = podcast_1.Podcast.safeParse(podcastData);
            if (!result.success) {
                return {
                    statusCode: 400,
                    body: JSON.stringify({
                        message: "Invalid Podcast object",
                        errors: result.error.issues
                    })
                };
            }
            const dbHandler = new dynamoDBHandler_1.DynamoDBHandler(podcast_1.Podcast, "PodBlock-Podcast");
            await dbHandler.write(result.data);
            return {
                statusCode: 201,
                body: JSON.stringify(result.data)
            };
        }
        catch (error) {
            console.error("Error handling podcast POST:", error);
            return {
                statusCode: 500,
                body: JSON.stringify({ message: "Internal Server Error" })
            };
        }
    }
};
//# sourceMappingURL=podcast.handler.js.map