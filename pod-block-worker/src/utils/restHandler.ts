import { APIGatewayProxyEventQueryStringParameters } from "aws-lambda";

type requestDetails = {
    path: string,
    method: string,
}

export type apiCallHandler = requestDetails & {
    handle: (queryParams?: APIGatewayProxyEventQueryStringParameters, requestBody?: unknown) => Promise<{ statusCode: number, body?: string /** stringified JSON */ }>
}

export class RestHandler {
    handlers: apiCallHandler[] = [];

    register(handler: apiCallHandler) {
        this.handlers.push(handler)
    }

    handle(request: requestDetails, queryParams?: APIGatewayProxyEventQueryStringParameters, requestBody?: unknown) {
        console.log('Handling request')
        const apiHandler = this.handlers.find(handler => handler.method === request.method && handler.path === request.path)
        if (!apiHandler) {
            return {
                statusCode: 400,
                body: `Unsupported api call: ${request.method} ${request.path}`
            }
        }
        return apiHandler.handle(queryParams, requestBody)
    }
}