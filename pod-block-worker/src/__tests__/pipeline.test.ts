import { SQSEvent } from "aws-lambda";
import { Episode } from "../types/episode";
import { TransactionHandler, transactionStatus } from "../utils/transactionHandler";
import { z } from "zod";

describe("Episode schema date_published serialization", () => {
    const baseEpisode = {
        title: "Test Ep",
        description: "Desc",
        mp3_rss_link: "https://example.com/ep.mp3",
        episode_guid: "11111111-1111-4111-8111-111111111111",
        podcast_id: "pod-1",
    };

    it("normalizes string dates to ISO strings", () => {
        const parsed = Episode.parse({
            ...baseEpisode,
            date_published: "2026-01-15T12:30:00Z",
        });
        expect(typeof parsed.date_published).toBe("string");
        expect(parsed.date_published).toBe("2026-01-15T12:30:00.000Z");
    });

    it("normalizes Date instances to ISO strings", () => {
        const parsed = Episode.parse({
            ...baseEpisode,
            date_published: new Date("2026-01-15T12:30:00.000Z"),
        });
        expect(typeof parsed.date_published).toBe("string");
        expect(parsed.date_published).toBe("2026-01-15T12:30:00.000Z");
    });

    it("rejects invalid dates", () => {
        const result = Episode.safeParse({
            ...baseEpisode,
            date_published: "not-a-date",
        });
        expect(result.success).toBe(false);
    });
});

describe("TransactionHandler batchItemFailures", () => {
    const makeEvent = (id: string, eventType: string): SQSEvent => ({
        Records: [
            {
                messageId: id,
                receiptHandle: "rh",
                body: "{}",
                attributes: {
                    ApproximateReceiveCount: "1",
                    SentTimestamp: "0",
                    SenderId: "s",
                    ApproximateFirstReceiveTimestamp: "0",
                },
                messageAttributes: {
                    eventType: { dataType: "String", stringValue: eventType },
                },
                md5OfBody: "",
                eventSource: "aws:sqs",
                eventSourceARN: "arn:aws:sqs:us-east-1:123:q",
                awsRegion: "us-east-1",
            },
        ],
    });

    it("reports failure when handler returns Error status", async () => {
        const router = new TransactionHandler();
        router.register({
            eventType: "Test:FailStatus",
            eventSchema: z.object({}),
            handle: async () => ({ id: "1", status: transactionStatus.Error }),
        });

        const res = await router.handle(makeEvent("msg-err", "Test:FailStatus"));
        expect(res.batchItemFailures).toEqual([{ itemIdentifier: "msg-err" }]);
    });

    it("reports failure when handler throws", async () => {
        const router = new TransactionHandler();
        router.register({
            eventType: "Test:Throw",
            eventSchema: z.object({}),
            handle: async () => {
                throw new Error("boom");
            },
        });

        const res = await router.handle(makeEvent("msg-throw", "Test:Throw"));
        expect(res.batchItemFailures).toEqual([{ itemIdentifier: "msg-throw" }]);
    });

    it("returns empty batchItemFailures on success", async () => {
        const router = new TransactionHandler();
        router.register({
            eventType: "Test:Ok",
            eventSchema: z.object({}),
            handle: async () => ({ id: "1", status: transactionStatus.Processing }),
        });

        const res = await router.handle(makeEvent("msg-ok", "Test:Ok"));
        expect(res.batchItemFailures).toEqual([]);
    });
});
