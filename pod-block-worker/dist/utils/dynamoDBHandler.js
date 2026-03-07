"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DynamoDBHandler = void 0;
const client_dynamodb_1 = require("@aws-sdk/client-dynamodb");
const util_dynamodb_1 = require("@aws-sdk/util-dynamodb");
class DynamoDBHandler {
    constructor(schema, tableName) {
        this.client = new client_dynamodb_1.DynamoDBClient({});
        this.schema = schema;
        this.tableName = tableName;
    }
    async write(data) {
        const validatedData = this.schema.parse(data);
        const params = {
            TableName: this.tableName,
            Item: (0, util_dynamodb_1.marshall)(validatedData, {
                removeUndefinedValues: true,
                convertClassInstanceToMap: true,
            }),
        };
        try {
            await this.client.send(new client_dynamodb_1.PutItemCommand(params));
        }
        catch (error) {
            console.error("Error writing to DynamoDB:", error);
            throw error;
        }
    }
    async read(key) {
        const params = {
            TableName: this.tableName,
            Key: (0, util_dynamodb_1.marshall)(key),
        };
        try {
            const { Item } = await this.client.send(new client_dynamodb_1.GetItemCommand(params));
            if (!Item) {
                return null;
            }
            const unmarshalledItem = (0, util_dynamodb_1.unmarshall)(Item);
            return this.schema.parse(unmarshalledItem);
        }
        catch (error) {
            console.error("Error reading from DynamoDB:", error);
            throw error;
        }
    }
}
exports.DynamoDBHandler = DynamoDBHandler;
//# sourceMappingURL=dynamoDBHandler.js.map