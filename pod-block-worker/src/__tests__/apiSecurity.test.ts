import { APIGatewayProxyEventV2 } from "aws-lambda";
import { authenticateAndAuthorize } from "../utils/authMiddleware";
import { jsonResponse, matchRoutePath, RestHandler } from "../utils/restHandler";
import { consumeDailyProcessingQuota } from "../utils/rateLimiter";

function makeJwtEvent(
    claims: Record<string, any>
): APIGatewayProxyEventV2 {
    return {
        version: "2.0",
        routeKey: "GET /me",
        rawPath: "/me",
        rawQueryString: "",
        headers: {},
        isBase64Encoded: false,
        requestContext: {
            accountId: "123",
            apiId: "api",
            domainName: "example.com",
            domainPrefix: "api",
            http: {
                method: "GET",
                path: "/me",
                protocol: "HTTP/1.1",
                sourceIp: "1.2.3.4",
                userAgent: "jest",
            },
            requestId: "req-1",
            routeKey: "GET /me",
            stage: "$default",
            time: "",
            timeEpoch: 0,
            authorizer: {
                jwt: { claims },
            },
        } as any,
    };
}

describe("RestHandler path matching & auth enforcement", () => {
    it("matches template path params and decodes values", () => {
        expect(
            matchRoutePath("/me/podcasts/{podcastId}", "/me/podcasts/pi%3A123")
        ).toEqual({ podcastId: "pi:123" });
        expect(
            matchRoutePath("/episodes/{episodeId}/audio", "/episodes/abc/audio")
        ).toEqual({ episodeId: "abc" });
        expect(
            matchRoutePath("/episodes/{episodeId}/audio", "/episodes/abc")
        ).toBeNull();
    });

    it("enforces admin role when requireAdmin is true", async () => {
        const rest = new RestHandler();
        rest.register({
            path: "/admin/users",
            method: "GET",
            requireAdmin: true,
            handle: async () => jsonResponse(200, { ok: true }),
        });

        const nonAdminRes = await rest.handle(
            { method: "GET", path: "/admin/users" },
            undefined,
            undefined,
            async () => ({
                auth: {
                    user_id: "u1",
                    email: "u1@example.com",
                    role: "user",
                    status: "approved",
                },
            })
        );
        expect(nonAdminRes.statusCode).toBe(403);

        const adminRes = await rest.handle(
            { method: "GET", path: "/admin/users" },
            undefined,
            undefined,
            async () => ({
                auth: {
                    user_id: "u0",
                    email: "admin@example.com",
                    role: "admin",
                    status: "approved",
                },
            })
        );
        expect(adminRes.statusCode).toBe(200);
    });
});

describe("authenticateAndAuthorize (invite-only & superuser bootstrap)", () => {
    const oldEnv = process.env.SUPERUSER_EMAIL;
    afterEach(() => {
        process.env.SUPERUSER_EMAIL = oldEnv;
    });

    it("rejects uninvited users with 403 INVITE_REQUIRED", async () => {
        process.env.SUPERUSER_EMAIL = "owner@example.com";
        const mockUsersDb = {
            read: jest.fn().mockResolvedValue(null),
            write: jest.fn(),
        };

        const res = await authenticateAndAuthorize(
            makeJwtEvent({ sub: "sub-stranger", email: "stranger@example.com" }),
            mockUsersDb as any
        );
        expect(res.errorResponse?.statusCode).toBe(403);
        expect(JSON.parse(res.errorResponse!.body!).code).toBe("INVITE_REQUIRED");
        expect(mockUsersDb.write).not.toHaveBeenCalled();
    });

    it("auto-bootstraps superuser matching SUPERUSER_EMAIL", async () => {
        process.env.SUPERUSER_EMAIL = "owner@example.com";
        const mockUsersDb = {
            read: jest.fn().mockResolvedValue(null),
            write: jest.fn().mockResolvedValue(undefined),
        };

        const res = await authenticateAndAuthorize(
            makeJwtEvent({ sub: "sub-owner", email: "Owner@Example.com" }),
            mockUsersDb as any
        );
        expect(res.auth).toEqual({
            user_id: "sub-owner",
            email: "owner@example.com",
            role: "admin",
            status: "approved",
        });
        expect(mockUsersDb.write).toHaveBeenCalledTimes(1);
    });

    it("updates last_active_at only when throttle window has elapsed", async () => {
        const now = new Date("2026-12-24T12:10:00.000Z");
        const updateFields = jest.fn().mockResolvedValue(undefined);
        const mockUsersDb = {
            read: jest
                .fn()
                .mockResolvedValueOnce({
                    user_id: "sub-1",
                    email: "u1@example.com",
                    role: "user",
                    status: "approved",
                    created_at: "2026-12-20T00:00:00.000Z",
                    updated_at: "2026-12-20T00:00:00.000Z",
                    last_active_at: "2026-12-24T12:08:00.000Z",
                })
                .mockResolvedValueOnce({
                    user_id: "sub-1",
                    email: "u1@example.com",
                    role: "user",
                    status: "approved",
                    created_at: "2026-12-20T00:00:00.000Z",
                    updated_at: "2026-12-20T00:00:00.000Z",
                    last_active_at: "2026-12-24T12:00:00.000Z",
                }),
            write: jest.fn(),
            updateFields,
        };

        const res1 = await authenticateAndAuthorize(
            makeJwtEvent({ sub: "sub-1", email: "u1@example.com" }),
            mockUsersDb as any,
            { now }
        );
        await res1.backgroundWork;
        expect(updateFields).not.toHaveBeenCalled();

        const res2 = await authenticateAndAuthorize(
            makeJwtEvent({ sub: "sub-1", email: "u1@example.com" }),
            mockUsersDb as any,
            { now }
        );
        await res2.backgroundWork;
        expect(updateFields).toHaveBeenCalledWith(
            { user_id: "sub-1" },
            { last_active_at: "2026-12-24T12:10:00.000Z" }
        );
    });

    it("blocks revoked users immediately", async () => {
        const mockUsersDb = {
            read: jest.fn().mockResolvedValue({
                user_id: "sub-revoked",
                email: "revoked@example.com",
                role: "user",
                status: "revoked",
                created_at: "2026-01-01T00:00:00.000Z",
                updated_at: "2026-01-02T00:00:00.000Z",
            }),
        };

        const res = await authenticateAndAuthorize(
            makeJwtEvent({ sub: "sub-revoked", email: "revoked@example.com" }),
            mockUsersDb as any
        );
        expect(res.errorResponse?.statusCode).toBe(403);
        expect(JSON.parse(res.errorResponse!.body!).code).toBe("ACCESS_REVOKED");
    });
});

describe("consumeDailyProcessingQuota", () => {
    it("allows requests below limit and rejects when ConditionalCheckFailedException occurs", async () => {
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({})
                .mockRejectedValueOnce(
                    Object.assign(new Error("limit"), {
                        name: "ConditionalCheckFailedException",
                    })
                ),
        };

        const first = await consumeDailyProcessingQuota("u1", {
            dailyLimit: 1,
            client: mockClient as any,
        });
        expect(first).toEqual({ allowed: true, limit: 1 });

        const second = await consumeDailyProcessingQuota("u1", {
            dailyLimit: 1,
            client: mockClient as any,
        });
        expect(second).toEqual({ allowed: false, limit: 1 });
    });
});
