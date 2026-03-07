"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TransactionHandler = exports.transactionStatus = void 0;
var transactionStatus;
(function (transactionStatus) {
    transactionStatus["NotStarted"] = "NotStarted";
    transactionStatus["Pending"] = "Pending";
    transactionStatus["Processing"] = "Processing";
    transactionStatus["Transcribing"] = "Transcribing";
    transactionStatus["Succeess"] = "Succeess";
    transactionStatus["Error"] = "Error";
    transactionStatus["Cancelled"] = "Cancelled";
})(transactionStatus || (exports.transactionStatus = transactionStatus = {}));
class TransactionHandler {
    constructor() {
        this.handlers = [];
    }
    register(handler) {
        this.handlers.push(handler);
    }
    async handle(event) {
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
                }
                catch (error) {
                    console.error(`Error processing eventType ${eventType}:`, error);
                }
            }
            else {
                console.warn(`No handler found for eventType: ${eventType}`);
            }
        }
    }
}
exports.TransactionHandler = TransactionHandler;
//# sourceMappingURL=transactionHandler.js.map