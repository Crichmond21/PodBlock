import { z } from "zod";
export declare class DynamoDBHandler<T extends z.ZodTypeAny> {
    private client;
    private schema;
    private tableName;
    constructor(schema: T, tableName: string);
    write(data: z.infer<T>): Promise<void>;
    read(key: Record<string, any>): Promise<z.infer<T> | null>;
}
//# sourceMappingURL=dynamoDBHandler.d.ts.map