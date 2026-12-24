import fs from "fs";
import path from "path";
import { getRestHandler } from "../entries/api";

// js-yaml is present via serverless in package-lock.json without @types/js-yaml
const yaml = require("js-yaml") as {
    DEFAULT_SCHEMA: unknown;
    Schema: { create: (base: unknown, types: unknown[]) => unknown };
    Type: new (
        tag: string,
        opts: { kind: "scalar" | "sequence" | "mapping" }
    ) => unknown;
    load: (input: string, opts?: { schema?: unknown }) => unknown;
};

const CFN_TAG_NAMES = [
    "Ref",
    "GetAtt",
    "Sub",
    "Join",
    "If",
    "Not",
    "Equals",
    "And",
    "Or",
    "Select",
    "Split",
    "FindInMap",
    "ImportValue",
    "Condition",
    "Base64",
    "Cidr",
    "GetAZs",
];

const CFN_SCHEMA = yaml.Schema.create(
    yaml.DEFAULT_SCHEMA,
    CFN_TAG_NAMES.flatMap((tag) =>
        (["scalar", "sequence", "mapping"] as const).map(
            (kind) => new yaml.Type(`!${tag}`, { kind })
        )
    )
);

describe("serverless.yml & API handler wiring", () => {
    it("parses serverless.yml cleanly and keeps HTTP API routes in sync with api.ts", () => {
        const serverlessPath = path.resolve(__dirname, "../../serverless.yml");
        const raw = fs.readFileSync(serverlessPath, "utf8");
        const doc = yaml.load(raw, { schema: CFN_SCHEMA }) as {
            functions?: {
                api_service?: {
                    events?: Array<{
                        httpApi?: { method: string; path: string };
                    }>;
                };
            };
        };

        const httpEvents = (doc.functions?.api_service?.events ?? [])
            .map((evt) => evt.httpApi)
            .filter((api): api is { method: string; path: string } =>
                Boolean(api)
            );

        const ymlRoutes = httpEvents
            .map((api) => `${api.method.toUpperCase()} ${api.path}`)
            .sort();

        const registeredRoutes = getRestHandler()
            .handlers.map((h) => `${h.method.toUpperCase()} ${h.path}`)
            .sort();

        expect(ymlRoutes.length).toBeGreaterThan(0);
        expect(ymlRoutes).toEqual(registeredRoutes);
    });
});
