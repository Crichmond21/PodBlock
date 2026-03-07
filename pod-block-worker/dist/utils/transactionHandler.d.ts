import { SQSEvent, SQSRecord } from "aws-lambda";
import { z } from 'zod';
export declare enum transactionStatus {
    NotStarted = "NotStarted",
    Pending = "Pending",
    Processing = "Processing",
    Transcribing = "Transcribing",
    Succeess = "Succeess",
    Error = "Error",
    Cancelled = "Cancelled"
}
type transactionDetails = {
    eventType: string;
    eventSchema: z.ZodObject;
};
export type sqsHandler = transactionDetails & {
    handle: (event: SQSRecord) => Promise<{
        id: string;
        status: transactionStatus;
    }>;
};
export declare class TransactionHandler {
    handlers: sqsHandler[];
    register(handler: sqsHandler): void;
    handle(event: SQSEvent): Promise<void>;
}
export {};
//# sourceMappingURL=transactionHandler.d.ts.map