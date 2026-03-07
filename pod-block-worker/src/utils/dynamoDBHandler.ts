import { DynamoDBClient, PutItemCommand, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { z } from "zod";

export class DynamoDBHandler<T extends z.ZodTypeAny> {
  private client: DynamoDBClient;
  private schema: T;
  private tableName: string;

  constructor(schema: T, tableName: string) {
    this.client = new DynamoDBClient({});
    this.schema = schema;
    this.tableName = tableName;
  }

  async write(data: z.infer<T>): Promise<void> {
    // Validate data using Zod schema
    const validatedData = this.schema.parse(data);

    const params = {
      TableName: this.tableName,
      Item: marshall(validatedData, {
        removeUndefinedValues: true,
        convertClassInstanceToMap: true,
      }),
    };

    try {
      await this.client.send(new PutItemCommand(params));
    } catch (error) {
      console.error("Error writing to DynamoDB:", error);
      throw error;
    }
  }

  async read(key: Record<string, any>): Promise<z.infer<T> | null> {
    const params = {
      TableName: this.tableName,
      Key: marshall(key),
    };

    try {
      const { Item } = await this.client.send(new GetItemCommand(params));
      if (!Item) {
        return null;
      }

      const unmarshalledItem = unmarshall(Item);
      // Validate retrieved data using Zod schema
      return this.schema.parse(unmarshalledItem);
    } catch (error) {
      console.error("Error reading from DynamoDB:", error);
      throw error;
    }
  }
}
