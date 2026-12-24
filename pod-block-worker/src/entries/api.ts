import { APIGatewayProxyEventV2 } from "aws-lambda";
import {
    ApproveUserAdminHandler,
    GetUsageAdminHandler,
    InviteUserAdminHandler,
    ListFlagsAdminHandler,
    ListUsersAdminHandler,
    ResolveFlagAdminHandler,
    RevokeUserAdminHandler,
} from "../restHandlers/admin.handler";
import {
    FlagEpisodeAdHandler,
    GetEpisodeAudioHandler,
    GetEpisodeStatusHandler,
    ListPodcastEpisodesHandler,
    ProcessEpisodeHandler,
} from "../restHandlers/episodes.handler";
import {
    DeleteMyPodcastHandler,
    GetMeHandler,
    GetMyFeedHandler,
    ListMyPodcastsHandler,
    SaveMyPodcastHandler,
} from "../restHandlers/me.handler";
import {
    FetchPodcastFeedHandler,
    SearchPodcastsHandler,
} from "../restHandlers/registry.handler";
import { authenticateAndAuthorize } from "../utils/authMiddleware";
import { jsonResponse, RestHandler } from "../utils/restHandler";

let apiRestHandler: RestHandler;

export function getRestHandler(): RestHandler {
    if (!apiRestHandler) {
        apiRestHandler = new RestHandler();

        apiRestHandler.register(GetMeHandler);
        apiRestHandler.register(GetMyFeedHandler);
        apiRestHandler.register(ListMyPodcastsHandler);
        apiRestHandler.register(SaveMyPodcastHandler);
        apiRestHandler.register(DeleteMyPodcastHandler);

        apiRestHandler.register(ListPodcastEpisodesHandler);
        apiRestHandler.register(GetEpisodeStatusHandler);
        apiRestHandler.register(ProcessEpisodeHandler);
        apiRestHandler.register(GetEpisodeAudioHandler);
        apiRestHandler.register(FlagEpisodeAdHandler);

        apiRestHandler.register(SearchPodcastsHandler);
        apiRestHandler.register(FetchPodcastFeedHandler);

        apiRestHandler.register(ListUsersAdminHandler);
        apiRestHandler.register(InviteUserAdminHandler);
        apiRestHandler.register(ApproveUserAdminHandler);
        apiRestHandler.register(RevokeUserAdminHandler);
        apiRestHandler.register(ListFlagsAdminHandler);
        apiRestHandler.register(ResolveFlagAdminHandler);
        apiRestHandler.register(GetUsageAdminHandler);
    }
    return apiRestHandler;
}

export const handler = async (event: APIGatewayProxyEventV2) => {
    let parsedBody: unknown;
    if (event.body) {
        try {
            const rawBody = event.isBase64Encoded
                ? Buffer.from(event.body, "base64").toString("utf-8")
                : event.body;
            parsedBody = JSON.parse(rawBody);
        } catch {
            return jsonResponse(400, { message: "Invalid JSON request body" });
        }
    }

    return getRestHandler().handle(
        {
            method: event.requestContext.http.method,
            path: event.rawPath,
        },
        event.queryStringParameters,
        parsedBody,
        () => authenticateAndAuthorize(event)
    );
};
