import { apiCallHandler } from "../utils/restHandler";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import { Podcast } from "../types/podcast";
import { randomUUID } from "crypto";

export const PodcastHandler: apiCallHandler = {
    path: '/podcast',
    method: "POST",
    handle: async (queryParams, requestBody) => {
        try {
            const podcastData = {
                ...(typeof requestBody === 'object' && requestBody !== null ? requestBody : {}),
                id: randomUUID()
            };

            const result = Podcast.safeParse(podcastData);

            if (!result.success) {
                return {
                    statusCode: 400,
                    body: JSON.stringify({
                        message: "Invalid Podcast object",
                        errors: result.error.issues
                    })
                };
            }

            const dbHandler = new DynamoDBHandler(Podcast, "PodBlock-Podcast");
            await dbHandler.write(result.data);

            return {
                statusCode: 201,
                body: JSON.stringify(result.data)
            };
        } catch (error) {
            console.error("Error handling podcast POST:", error);
            return {
                statusCode: 500,
                body: JSON.stringify({ message: "Internal Server Error" })
            };
        }
    }
}