import { APIGatewayProxyEventQueryStringParameters } from "aws-lambda";
type requestDetails = {
    path: string;
    method: string;
};
export type apiCallHandler = requestDetails & {
    handle: (queryParams?: APIGatewayProxyEventQueryStringParameters, requestBody?: unknown) => Promise<{
        statusCode: number;
        body?: string;
    }>;
};
export declare class RestHandler {
    handlers: apiCallHandler[];
    register(handler: apiCallHandler): void;
    handle(request: requestDetails, queryParams?: APIGatewayProxyEventQueryStringParameters, requestBody?: unknown): Promise<{
        statusCode: number;
        body?: string;
    }> | {
        statusCode: number;
        body: string;
    };
}
export {};
//# sourceMappingURL=restHandler.d.ts.map