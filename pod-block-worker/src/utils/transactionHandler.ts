import { SQSEvent, SQSRecord } from "aws-lambda";
import { z } from 'zod';

export enum transactionStatus {
    NotStarted = "NotStarted",
    Pending = "Pending",
    Processing = "Processing",
    Transcribing = "Transcribing",
    Succeess = "Succeess",
    Error = "Error",
    Cancelled = "Cancelled",
}

type transactionDetails = {
    eventType: string;
    eventSchema: z.ZodObject;
}

export type sqsHandler = transactionDetails & {
    handle: (event: SQSRecord) => Promise<{ id: string, status: transactionStatus }>
}

export class TransactionHandler {
    handlers: sqsHandler[] = [];

    register(handler: sqsHandler) {
        this.handlers.push(handler)
    }

    async handle(event: SQSEvent) {
        console.log('Handling request');

        for (const record of event.Records) {
            const eventType = record.messageAttributes['eventType']?.stringValue;

            if (!eventType) {
                console.warn('Record missing eventType in messageAttributes');
                continue;
            }

            const handler = this.handlers.find(h => h.eventType === eventType);

            if (handler) {
                try {
                    await handler.handle(record);
                } catch (error) {
                    console.error(`Error processing eventType ${eventType}:`, error);
                }
            } else {
                console.warn(`No handler found for eventType: ${eventType}`);
            }
        }
    }
}
