import {
  DynamoDBClient,
  PutItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { z } from "zod";

export class DynamoDBHandler<T extends z.ZodTypeAny> {
  private client: DynamoDBClient;
  private schema: T;
  private tableName: string;

  constructor(schema: T, tableName: string, client?: DynamoDBClient) {
    this.client = client ?? new DynamoDBClient({});
    this.schema = schema;
    this.tableName = tableName;
  }

  async write(data: z.infer<T>, conditionExpression?: string, conditionValues?: Record<string, any>): Promise<void> {
    // Validate data using Zod schema
    const validatedData = this.schema.parse(data);

    const params: any = {
      TableName: this.tableName,
      Item: marshall(validatedData, {
        removeUndefinedValues: true,
      }),
    };

    if (conditionExpression) {
      params.ConditionExpression = conditionExpression;
    }
    if (conditionValues) {
      params.ExpressionAttributeValues = marshall(conditionValues, {
        removeUndefinedValues: true,
      });
    }

    try {
      await this.client.send(new PutItemCommand(params));
    } catch (error) {
      if ((error as any)?.name !== "ConditionalCheckFailedException") {
        console.error("Error writing to DynamoDB:", error);
      }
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

  async delete(key: Record<string, any>): Promise<void> {
    try {
      await this.client.send(
        new DeleteItemCommand({
          TableName: this.tableName,
          Key: marshall(key),
        })
      );
    } catch (error) {
      console.error("Error deleting from DynamoDB:", error);
      throw error;
    }
  }

  async query(options: {
    indexName?: string;
    keyConditionExpression: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues: Record<string, any>;
    filterExpression?: string;
    scanIndexForward?: boolean;
    limit?: number;
    exclusiveStartKey?: Record<string, any>;
  }): Promise<{ items: Array<z.infer<T>>; lastEvaluatedKey?: Record<string, any> }> {
    const params: any = {
      TableName: this.tableName,
      KeyConditionExpression: options.keyConditionExpression,
      ExpressionAttributeValues: marshall(options.expressionAttributeValues, {
        removeUndefinedValues: true,
      }),
      ScanIndexForward: options.scanIndexForward,
      Limit: options.limit,
    };

    if (options.indexName) params.IndexName = options.indexName;
    if (options.expressionAttributeNames) params.ExpressionAttributeNames = options.expressionAttributeNames;
    if (options.filterExpression) params.FilterExpression = options.filterExpression;
    if (options.exclusiveStartKey) params.ExclusiveStartKey = options.exclusiveStartKey;

    try {
      const response = await this.client.send(new QueryCommand(params));
      const items = (response.Items ?? []).map((item) =>
        this.schema.parse(unmarshall(item))
      );
      return {
        items,
        lastEvaluatedKey: response.LastEvaluatedKey,
      };
    } catch (error) {
      console.error("Error querying DynamoDB:", error);
      throw error;
    }
  }

  async scanAll<S extends z.ZodTypeAny = T>(options?: {
    filterExpression?: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues?: Record<string, any>;
    projectionExpression?: string;
    itemSchema?: S;
  }): Promise<Array<z.infer<S>>> {
    const params: any = {
      TableName: this.tableName,
    };
    if (options?.filterExpression) params.FilterExpression = options.filterExpression;
    if (options?.expressionAttributeNames) params.ExpressionAttributeNames = options.expressionAttributeNames;
    if (options?.expressionAttributeValues) {
      params.ExpressionAttributeValues = marshall(options.expressionAttributeValues, {
        removeUndefinedValues: true,
      });
    }
    if (options?.projectionExpression) {
      params.ProjectionExpression = options.projectionExpression;
    }

    const schema = (options?.itemSchema ?? this.schema) as S;

    try {
      const allItems: Array<z.infer<S>> = [];
      let lastKey: Record<string, any> | undefined;
      do {
        const response = await this.client.send(
          new ScanCommand(
            lastKey ? { ...params, ExclusiveStartKey: lastKey } : params
          )
        );
        for (const item of response.Items ?? []) {
          allItems.push(schema.parse(unmarshall(item)));
        }
        lastKey = response.LastEvaluatedKey;
      } while (lastKey);
      return allItems;
    } catch (error) {
      console.error("Error scanning DynamoDB:", error);
      throw error;
    }
  }

  async updateFields(
    key: Record<string, any>,
    updates: Record<string, any>,
    removeAttrs: string[] = []
  ): Promise<void> {
    const entries = Object.entries(updates).filter(
      ([, value]) => value !== undefined
    );
    if (entries.length === 0 && removeAttrs.length === 0) {
      return;
    }

    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};
    const setExpressions: string[] = [];
    const removeExpressions: string[] = [];

    entries.forEach(([attr, value], index) => {
      const namePlaceholder = `#attr${index}`;
      const valuePlaceholder = `:val${index}`;
      expressionAttributeNames[namePlaceholder] = attr;
      expressionAttributeValues[valuePlaceholder] = value;
      setExpressions.push(`${namePlaceholder} = ${valuePlaceholder}`);
    });

    removeAttrs.forEach((attr, index) => {
      const namePlaceholder = `#rem${index}`;
      expressionAttributeNames[namePlaceholder] = attr;
      removeExpressions.push(namePlaceholder);
    });

    const clauses: string[] = [];
    if (setExpressions.length > 0) clauses.push(`SET ${setExpressions.join(", ")}`);
    if (removeExpressions.length > 0) clauses.push(`REMOVE ${removeExpressions.join(", ")}`);

    const params: any = {
      TableName: this.tableName,
      Key: marshall(key),
      UpdateExpression: clauses.join(" "),
      ExpressionAttributeNames: expressionAttributeNames,
    };

    if (Object.keys(expressionAttributeValues).length > 0) {
      params.ExpressionAttributeValues = marshall(expressionAttributeValues, {
        removeUndefinedValues: true,
      });
    }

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
