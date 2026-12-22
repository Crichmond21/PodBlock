import {
  DynamoDBClient,
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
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

  async updateFields(
    key: Record<string, any>,
    updates: Record<string, any>
  ): Promise<void> {
    const entries = Object.entries(updates).filter(
      ([, value]) => value !== undefined
    );
    if (entries.length === 0) {
      return;
    }

    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};
    const setExpressions: string[] = [];

    entries.forEach(([attr, value], index) => {
      const namePlaceholder = `#attr${index}`;
      const valuePlaceholder = `:val${index}`;
      expressionAttributeNames[namePlaceholder] = attr;
      expressionAttributeValues[valuePlaceholder] = value;
      setExpressions.push(`${namePlaceholder} = ${valuePlaceholder}`);
    });

    const params = {
      TableName: this.tableName,
      Key: marshall(key),
      UpdateExpression: `SET ${setExpressions.join(", ")}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: marshall(expressionAttributeValues, {
        removeUndefinedValues: true,
      }),
    };

    try {
      await this.client.send(new UpdateItemCommand(params));
    } catch (error) {
      console.error("Error updating DynamoDB item:", error);
      throw error;
    }
  }

  async recordCompletedChunk(
    key: Record<string, any>,
    chunkIndex: number
  ): Promise<{ added: boolean; completedCount: number; item?: Record<string, any> }> {
    const params = {
      TableName: this.tableName,
      Key: marshall(key),
      UpdateExpression: "ADD #completed :chunkSet",
      ConditionExpression:
        "attribute_not_exists(#completed) OR NOT contains(#completed, :chunkNum)",
      ExpressionAttributeNames: {
        "#completed": "completed_chunk_indices",
      },
      ExpressionAttributeValues: {
        ":chunkSet": { NS: [String(chunkIndex)] },
        ":chunkNum": { N: String(chunkIndex) },
      },
      ReturnValues: "ALL_NEW" as const,
    };

    try {
      const result = await this.client.send(new UpdateItemCommand(params));
      const item = result.Attributes ? unmarshall(result.Attributes) : undefined;
      const completed = item?.completed_chunk_indices;
      const completedCount =
        completed instanceof Set ? completed.size : 0;

      return { added: true, completedCount, item };
    } catch (error: any) {
      if (error?.name === "ConditionalCheckFailedException") {
        return { added: false, completedCount: 0 };
      }
      console.error("Error recording completed chunk in DynamoDB:", error);
      throw error;
    }
  }
}
