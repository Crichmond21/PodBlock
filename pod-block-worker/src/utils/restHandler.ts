import { APIGatewayProxyEventQueryStringParameters } from "aws-lambda";
import { AuthContext } from "./authMiddleware";

export interface ApiRequestContext {
    method: string;
    path: string;
    queryParams?: APIGatewayProxyEventQueryStringParameters;
    pathParams: Record<string, string>;
    body?: unknown;
    auth?: AuthContext;
}

export interface ApiResponse {
    statusCode: number;
    headers?: Record<string, string>;
    body?: string;
}

export interface apiCallHandler {
    path: string;
    method: string;
    requireAuth?: boolean;
    requireAdmin?: boolean;
    handle: (ctx: ApiRequestContext) => Promise<ApiResponse>;
}

export function jsonResponse(
    statusCode: number,
    data?: unknown,
    extraHeaders?: Record<string, string>
): ApiResponse {
    if (statusCode === 204 || data === undefined) {
        return extraHeaders ? { statusCode, headers: extraHeaders } : { statusCode };
    }
    return {
        statusCode,
        headers: {
            "Content-Type": "application/json",
            ...extraHeaders,
        },
        body: JSON.stringify(data),
    };
}

export function parseLimit(
    raw: string | undefined,
    defaultLimit: number,
    maxLimit: number
): number {
    const num = raw ? Number(raw) : defaultLimit;
    return Number.isFinite(num)
        ? Math.max(1, Math.min(maxLimit, num))
        : defaultLimit;
}

/**
 * Matches a route template like `/me/podcasts/{podcastId}` against a request path,
 * returning decoded path parameters on match or `null` otherwise.
 */
export function matchRoutePath(
    template: string,
    actualPath: string
): Record<string, string> | null {
    const cleanTemplate = template.replace(/\/+$/, "") || "/";
    const cleanActual = actualPath.replace(/\/+$/, "") || "/";

    const templateParts = cleanTemplate.split("/");
    const actualParts = cleanActual.split("/");

    if (templateParts.length !== actualParts.length) {
        return null;
    }

    const params: Record<string, string> = {};
    for (let i = 0; i < templateParts.length; i++) {
        const tPart = templateParts[i];
        const aPart = actualParts[i];

        if (tPart.startsWith("{") && tPart.endsWith("}")) {
            const paramName = tPart.slice(1, -1);
            if (!aPart) return null;
            params[paramName] = decodeURIComponent(aPart);
        } else if (tPart !== aPart) {
            return null;
        }
    }

    return params;
}

export type AuthResolver = () => Promise<{
    auth?: AuthContext;
    errorResponse?: ApiResponse;
    backgroundWork?: Promise<void>;
}>;

export class RestHandler {
    handlers: apiCallHandler[] = [];

    register(handler: apiCallHandler) {
        this.handlers.push(handler);
    }

    async handle(
        request: { method: string; path: string },
        queryParams?: APIGatewayProxyEventQueryStringParameters,
        requestBody?: unknown,
        resolveAuth?: AuthResolver
    ): Promise<ApiResponse> {
        let matchedHandler: apiCallHandler | undefined;
        let pathParams: Record<string, string> = {};

        for (const handler of this.handlers) {
            if (handler.method.toUpperCase() !== request.method.toUpperCase()) {
                continue;
            }
            const params = matchRoutePath(handler.path, request.path);
            if (params !== null) {
                matchedHandler = handler;
                pathParams = params;
                break;
            }
        }

        if (!matchedHandler) {
            return jsonResponse(404, {
                message: `Unsupported api call: ${request.method} ${request.path}`,
            });
        }

        let auth: AuthContext | undefined;
        let backgroundWork: Promise<void> | undefined;
        if (matchedHandler.requireAuth !== false) {
            if (!resolveAuth) {
                return jsonResponse(401, { message: "Unauthorized" });
            }
            const authResult = await resolveAuth();
            if (authResult.errorResponse) {
                return authResult.errorResponse;
            }
            auth = authResult.auth;
            backgroundWork = authResult.backgroundWork;
            if (!auth) {
                return jsonResponse(401, { message: "Unauthorized" });
            }
            if (matchedHandler.requireAdmin && auth.role !== "admin") {
                return jsonResponse(403, { message: "Admin access required" });
            }
        }

        const [response] = await Promise.all([
            matchedHandler.handle({
                method: request.method,
                path: request.path,
                queryParams,
                pathParams,
                body: requestBody,
                auth,
            }),
            backgroundWork,
        ]);
        return response;
    }
}
