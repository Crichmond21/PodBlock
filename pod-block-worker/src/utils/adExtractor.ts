import {
    BedrockRuntimeClient,
    ConverseCommand,
    ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import * as z from "zod";
import { AdInterval } from "../types/episode";
import {
    NormalizedTranscription,
    TranscriptionSegment,
} from "./audioChunker";

export const DEFAULT_AD_EXTRACTION_MODEL_ID = "us.amazon.nova-lite-v1:0";
const TOOL_NAME = "record_ad_intervals";

export interface TranscriptWindow {
    windowIndex: number;
    startSegmentId: number;
    endSegmentId: number;
    startSeconds: number;
    endSeconds: number;
    text: string;
}

export interface AdExtractionUsage {
    inputTokens: number;
    outputTokens: number;
}

export interface ExtractAdIntervalsOutput {
    ad_intervals: AdInterval[];
    modelId: string;
    windowsProcessed: number;
    usage: AdExtractionUsage;
}

export interface ExtractAdIntervalsOptions {
    modelId?: string;
    podcastTitle?: string;
    episodeTitle?: string;
    episodeDescription?: string;
    minConfidence?: AdInterval["confidence"];
    minDurationSeconds?: number;
    maxWindowChars?: number;
    overlapSegments?: number;
    maxAttemptsPerWindow?: number;
    client?: Pick<BedrockRuntimeClient, "send">;
}

const ModelAdSegmentIntervalSchema = z
    .object({
        startSegmentId: z.number().int().nonnegative(),
        endSegmentId: z.number().int().nonnegative(),
        confidence: z.enum(["high", "medium", "low"]).default("medium"),
        adType: z
            .enum([
                "host_read",
                "dynamic_insertion",
                "promo",
                "sponsor_mention",
                "unknown",
            ])
            .default("unknown"),
        sponsor: z.string().optional(),
        reason: z.string().min(1).default("Detected advertisement segment"),
    })
    .refine((v) => v.endSegmentId >= v.startSegmentId, {
        message: "endSegmentId must be greater than or equal to startSegmentId",
    });

const ModelAdExtractionResultSchema = z.object({
    ad_intervals: z.array(ModelAdSegmentIntervalSchema),
});

const AD_INTERVALS_JSON_SCHEMA = {
    type: "object",
    properties: {
        ad_intervals: {
            type: "array",
            description:
                "Ordered list of unambiguous commercial advertisement, paid sponsorship, or third-party promo intervals detected in this transcript window. Return an empty array [] if no ads are present.",
            items: {
                type: "object",
                properties: {
                    startSegmentId: {
                        type: "integer",
                        description:
                            "Segment ID number (the integer after # at the start of the line) where the advertisement begins.",
                    },
                    endSegmentId: {
                        type: "integer",
                        description:
                            "Segment ID number where the advertisement ends; must be >= startSegmentId.",
                    },
                    confidence: {
                        type: "string",
                        enum: ["high", "medium", "low"],
                        description:
                            "Use 'high' for clear commercial reads/ads with sponsor names or CTAs, 'medium' only when promotional intent is clear; omit uncertain segments instead of emitting 'low'.",
                    },
                    adType: {
                        type: "string",
                        enum: [
                            "host_read",
                            "dynamic_insertion",
                            "promo",
                            "sponsor_mention",
                            "unknown",
                        ],
                        description: "Classification of the advertisement.",
                    },
                    sponsor: {
                        type: "string",
                        description:
                            "Commercial brand, product, service, or external promoted show. Omit if unclear (never put the podcast's own show name or 'N/A').",
                    },
                    reason: {
                        type: "string",
                        description:
                            "Brief explanation of the commercial pitch and exact CTA (e.g. promo code, website URL, sign-up/visit instruction).",
                    },
                },
                required: [
                    "startSegmentId",
                    "endSegmentId",
                    "confidence",
                    "adType",
                    "reason",
                ],
                additionalProperties: false,
            },
        },
    },
    required: ["ad_intervals"],
    additionalProperties: false,
};

function formatSegmentTimestamp(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) {
        return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Formats transcript segments as `#id [timestamp]: text` into overlapping windows bounded by
 * character count. Using integer segment IDs prevents timestamp drift/hallucination while
 * timestamps allow direct alignment with show chapter markers in the episode description.
 */
export function buildTranscriptWindows(
    transcription: NormalizedTranscription,
    maxWindowChars: number = 35_000,
    overlapSegments: number = 25
): { windows: TranscriptWindow[]; segmentsById: Map<number, TranscriptionSegment> } {
    const segments: TranscriptionSegment[] = transcription.segments.filter(
        (seg) => seg.text.trim().length > 0 && seg.end > seg.start
    );

    if (segments.length === 0) {
        throw new Error(
            "Cannot extract ad intervals: transcription has no timestamped segments"
        );
    }

    const segmentsById = new Map<number, TranscriptionSegment>();
    const formattedLines: string[] = [];

    for (const seg of segments) {
        segmentsById.set(seg.id, seg);
        formattedLines.push(
            `#${seg.id} [${formatSegmentTimestamp(seg.start)}]: ${seg.text.trim()}`
        );
    }

    const windows: TranscriptWindow[] = [];
    let startIdx = 0;

    while (startIdx < segments.length) {
        let endIdx = startIdx;
        let currentChars = 0;

        while (endIdx < segments.length) {
            const lineLen = formattedLines[endIdx].length + 1;
            if (endIdx > startIdx && currentChars + lineLen > maxWindowChars) {
                break;
            }
            currentChars += lineLen;
            endIdx++;
        }

        windows.push({
            windowIndex: windows.length,
            startSegmentId: segments[startIdx].id,
            endSegmentId: segments[endIdx - 1].id,
            startSeconds: segments[startIdx].start,
            endSeconds: segments[endIdx - 1].end,
            text: formattedLines.slice(startIdx, endIdx).join("\n"),
        });

        if (endIdx >= segments.length) {
            break;
        }

        const nextStart = Math.max(startIdx + 1, endIdx - overlapSegments);
        startIdx = nextStart;
    }

    return { windows, segmentsById };
}

const CONFIDENCE_RANK: Record<AdInterval["confidence"], number> = {
    high: 3,
    medium: 2,
    low: 1,
};

const PLACEHOLDER_SPONSORS = new Set([
    "n/a",
    "na",
    "none",
    "null",
    "unknown",
    "-",
]);

function normalizeSponsorName(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (PLACEHOLDER_SPONSORS.has(trimmed.toLowerCase())) {
        return undefined;
    }
    return trimmed;
}

export interface NormalizeAdIntervalsOptions {
    durationSeconds?: number;
    mergeGapSeconds?: number;
    minDurationSeconds?: number;
    minConfidence?: AdInterval["confidence"];
    podcastTitle?: string;
    requireSponsorForNonDynamic?: boolean;
}

/**
 * Clamps, validates, sorts, and merges overlapping or nearly-adjacent ad intervals.
 */
export function normalizeAndMergeAdIntervals(
    intervals: AdInterval[],
    durationSecondsOrOptions?: number | NormalizeAdIntervalsOptions,
    mergeGapSecondsArg: number = 2.0,
    minDurationSecondsArg: number = 1.0
): AdInterval[] {
    const opts: NormalizeAdIntervalsOptions =
        typeof durationSecondsOrOptions === "object" && durationSecondsOrOptions !== null
            ? durationSecondsOrOptions
            : {
                  durationSeconds:
                      typeof durationSecondsOrOptions === "number"
                          ? durationSecondsOrOptions
                          : undefined,
                  mergeGapSeconds: mergeGapSecondsArg,
                  minDurationSeconds: minDurationSecondsArg,
              };

    const durationSeconds = opts.durationSeconds;
    const mergeGapSeconds = opts.mergeGapSeconds ?? 2.0;
    const minDurationSeconds = opts.minDurationSeconds ?? 1.0;
    const minConfidenceRank = CONFIDENCE_RANK[opts.minConfidence ?? "low"];
    const normalizedShowTitle = opts.podcastTitle?.trim().toLowerCase();

    const cleaned: AdInterval[] = [];

    for (const item of intervals) {
        if (CONFIDENCE_RANK[item.confidence] < minConfidenceRank) {
            continue;
        }

        const startSeconds = Math.max(0, Number(item.startSeconds.toFixed(3)));
        const rawEnd =
            typeof durationSeconds === "number" && durationSeconds > 0
                ? Math.min(item.endSeconds, durationSeconds)
                : item.endSeconds;
        const endSeconds = Number(rawEnd.toFixed(3));

        if (endSeconds - startSeconds < minDurationSeconds) {
            continue;
        }

        const sponsor = normalizeSponsorName(item.sponsor);
        if (
            opts.requireSponsorForNonDynamic &&
            !sponsor &&
            item.adType !== "dynamic_insertion"
        ) {
            continue;
        }
        if (
            normalizedShowTitle &&
            sponsor &&
            sponsor.toLowerCase() === normalizedShowTitle &&
            item.adType === "sponsor_mention" &&
            item.confidence !== "high"
        ) {
            continue;
        }

        cleaned.push({
            ...item,
            startSeconds,
            endSeconds,
            sponsor,
            reason: item.reason.trim(),
        });
    }

    cleaned.sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);

    const merged: AdInterval[] = [];
    for (const current of cleaned) {
        const prev = merged[merged.length - 1];
        if (!prev || current.startSeconds > prev.endSeconds + mergeGapSeconds) {
            merged.push(current);
            continue;
        }

        prev.endSeconds = Math.max(prev.endSeconds, current.endSeconds);
        if (CONFIDENCE_RANK[current.confidence] > CONFIDENCE_RANK[prev.confidence]) {
            prev.confidence = current.confidence;
        }
        if (prev.adType === "unknown" && current.adType !== "unknown") {
            prev.adType = current.adType;
        }
        if (!prev.sponsor && current.sponsor) {
            prev.sponsor = current.sponsor;
        } else if (
            prev.sponsor &&
            current.sponsor &&
            prev.sponsor.toLowerCase() !== current.sponsor.toLowerCase() &&
            !prev.sponsor.toLowerCase().includes(current.sponsor.toLowerCase())
        ) {
            prev.sponsor = `${prev.sponsor}, ${current.sponsor}`;
        }
        if (!prev.reason.includes(current.reason)) {
            prev.reason = `${prev.reason}; ${current.reason}`;
        }
    }

    return merged;
}

function buildPrompts(
    window: TranscriptWindow,
    podcastTitle?: string,
    episodeTitle?: string,
    episodeDescription?: string,
    repairError?: string,
    jsonOnlyFallback: boolean = false
): { system: string; user: string } {
    const system = [
        "You are a conservative, high-precision podcast audio editor detecting commercial advertisements to remove from episode audio.",
        "Precision matters more than recall: false positives delete genuine episode conversation. Many podcast episodes contain ZERO ads—returning an empty `ad_intervals` array is normal and expected when no ads appear.",
        "Each line begins with `#id [timestamp]: text`.",
        "ONLY mark segments that are unambiguous paid sponsorships, dynamically inserted commercials, host-read ad spots, or explicit commercial promo reads that contain a clear commercial call-to-action (CTA) or unmistakable third-party commercial pitch (such as a spoken website URL like brand.com/show, promo/discount code, purchase/free-trial/download/visit instruction, or explicit 'sponsored by' / 'brought to you by' commercial message).",
        "If an interval has NO clear spoken commercial call-to-action (CTA) or concrete advertiser pitch, omit it. Every `host_read`, `promo`, or `sponsor_mention` MUST identify a real commercial brand/product/external show in `sponsor`.",
        "Strict exclusions — NEVER mark any of the following as ads:",
        "- The podcast's own show name, title, host introductions, or episode sign-offs (e.g. 'This is [Show Name]', 'Thanks for listening', 'See you next week').",
        "- Inside jokes, sarcastic/parody 'brought to you by' shoutouts to hosts/friends/crew, humorous fake business ideas, or casual banter/merch mentions that lack a concrete external URL, promo code, or actionable commercial CTA.",
        "- Discussion, analysis, debate, praise, or commentary about topics, guests, books, industries, policies, brands, cars, or current events related to the Episode Title or Episode Description—even if speakers sound supportive or persuasive.",
        "- Speculative or 'implied' CTAs (e.g. hosts saying 'we should have a psychiatrist on' or discussing mental health/workplace stress is conversation, NOT an implied ad CTA).",
        "Use Show Name, Episode Title, and Episode Description as grounding context: match transcript `[timestamp]` markers against timestamped chapters in Episode Description—segments inside non-sponsor show chapters (such as `55:40 Job Security...` or guest discussion chapters like `01:00:29 Rich Rebuilds`) are episode content (NOT ads). Conversely, explicit sponsors listed in the description confirm real sponsor reads ONLY when that sponsor/offer is actually spoken in those transcript segments (never infer or hallucinate a sponsor from metadata alone).",
        "Do NOT emit low-confidence guesses—if you are not confident a segment is a real commercial ad or sponsor read, omit it.",
        "Include the full ad read from its opening transition line to its closing call-to-action/disclaimer line using exact segment IDs from this window.",
        `You MUST respond by calling the ${TOOL_NAME} tool conforming strictly to its JSON schema (or returning strictly valid JSON if tool invocation is disabled).`,
    ].join("\n");

    const metadataLines: string[] = [];
    if (podcastTitle) metadataLines.push(`Show Name: ${podcastTitle}`);
    if (episodeTitle) metadataLines.push(`Episode Title: ${episodeTitle}`);
    if (episodeDescription) metadataLines.push(`Episode Description: ${episodeDescription}`);
    metadataLines.push(
        `Transcript Window #${window.windowIndex + 1} (segments #${window.startSegmentId}..#${window.endSegmentId})`
    );

    const parts = [
        metadataLines.join("\n"),
        "",
        "Transcript:",
        window.text,
    ];

    if (repairError) {
        parts.push(
            "",
            jsonOnlyFallback
                ? `IMPORTANT: Respond ONLY with a raw JSON object matching { "ad_intervals": [ { "startSegmentId": number, "endSegmentId": number, "confidence": "high"|"medium"|"low", "adType": "host_read"|"dynamic_insertion"|"promo"|"sponsor_mention"|"unknown", "sponsor"?: string, "reason": string } ] } (no markdown fences or extra commentary). Previous error: ${repairError}`
                : `IMPORTANT: Your previous response failed strict schema validation with the following error. Fix the output and call ${TOOL_NAME} again:\n${repairError}`
        );
    }

    return { system, user: parts.join("\n") };
}

function extractRawPayloadFromConverse(
    response: ConverseCommandOutput
): unknown {
    const contentBlocks = response.output?.message?.content ?? [];

    for (const block of contentBlocks) {
        if (block.toolUse && block.toolUse.name === TOOL_NAME) {
            return block.toolUse.input;
        }
    }

    // Fallback: if a model emits JSON in a text block despite toolChoice, try extracting it
    for (const block of contentBlocks) {
        if (typeof block.text === "string" && block.text.trim()) {
            const cleaned = block.text
                .trim()
                .replace(/^```(?:json)?\s*/i, "")
                .replace(/\s*```$/i, "");
            try {
                return JSON.parse(cleaned);
            } catch {
                // Ignore non-JSON text and let validation/repair handle it
            }
        }
    }

    return undefined;
}

async function extractWindowWithRetry(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    window: TranscriptWindow,
    segmentsById: Map<number, TranscriptionSegment>,
    podcastTitle: string | undefined,
    episodeTitle: string | undefined,
    episodeDescription: string | undefined,
    maxAttempts: number
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    let lastError = "";
    let useToolChoice = true;
    const totalUsage: AdExtractionUsage = { inputTokens: 0, outputTokens: 0 };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { system, user } = buildPrompts(
            window,
            podcastTitle,
            episodeTitle,
            episodeDescription,
            attempt > 1 ? lastError : undefined,
            !useToolChoice
        );

        const command = new ConverseCommand({
            modelId,
            system: [{ text: system }],
            messages: [{ role: "user", content: [{ text: user }] }],
            inferenceConfig: {
                temperature: 0,
                maxTokens: 4096,
            },
            ...(useToolChoice
                ? {
                      toolConfig: {
                          tools: [
                              {
                                  toolSpec: {
                                      name: TOOL_NAME,
                                      description:
                                          "Records all detected advertisement intervals using exact segment IDs.",
                                      inputSchema: { json: AD_INTERVALS_JSON_SCHEMA as any },
                                  },
                              },
                          ],
                          toolChoice: { tool: { name: TOOL_NAME } },
                      },
                  }
                : {}),
        });

        let response: ConverseCommandOutput;
        try {
            response = await client.send(command);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isToolSeqError =
                msg.includes("ToolUse") ||
                (err instanceof Error && err.name === "ModelErrorException");
            if (isToolSeqError) {
                useToolChoice = false;
            }
            lastError = msg;
            continue;
        }

        totalUsage.inputTokens += response.usage?.inputTokens ?? 0;
        totalUsage.outputTokens += response.usage?.outputTokens ?? 0;

        const rawPayload = extractRawPayloadFromConverse(response);
        if (rawPayload === undefined) {
            lastError = `Model did not invoke ${TOOL_NAME} or return valid JSON (stopReason=${response.stopReason ?? "unknown"}).`;
            continue;
        }

        const parsed = ModelAdExtractionResultSchema.safeParse(rawPayload);
        if (!parsed.success) {
            lastError = parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
                .join("; ");
            continue;
        }

        const resolved: AdInterval[] = [];
        let rangeError: string | null = null;

        for (const item of parsed.data.ad_intervals) {
            if (
                item.startSegmentId < window.startSegmentId ||
                item.endSegmentId > window.endSegmentId
            ) {
                rangeError = `Segment range #${item.startSegmentId}..#${item.endSegmentId} is outside window bounds [#${window.startSegmentId}..#${window.endSegmentId}].`;
                break;
            }

            const startSeg = segmentsById.get(item.startSegmentId);
            const endSeg = segmentsById.get(item.endSegmentId);
            if (!startSeg || !endSeg) {
                rangeError = `Segment ID #${!startSeg ? item.startSegmentId : item.endSegmentId} does not exist in this transcript.`;
                break;
            }

            resolved.push({
                startSeconds: startSeg.start,
                endSeconds: endSeg.end,
                confidence: item.confidence,
                adType: item.adType,
                sponsor: item.sponsor,
                reason: item.reason,
            });
        }

        if (rangeError) {
            lastError = rangeError;
            continue;
        }

        return {
            intervals: resolved,
            usage: totalUsage,
        };
    }

    throw new Error(
        `Ad extraction failed schema validation for window ${window.windowIndex} after ${maxAttempts} attempts: ${lastError}`
    );
}

/**
 * Extracts and validates advertisement intervals from a normalized episode transcription
 * using AWS Bedrock Converse with strict schema enforcement and automatic repair retries.
 */
export async function extractAdIntervals(
    transcription: NormalizedTranscription,
    options: ExtractAdIntervalsOptions = {}
): Promise<ExtractAdIntervalsOutput> {
    const modelId =
        options.modelId ||
        process.env.AD_EXTRACTION_MODEL_ID ||
        DEFAULT_AD_EXTRACTION_MODEL_ID;
    const maxWindowChars = options.maxWindowChars ?? 35_000;
    const overlapSegments = options.overlapSegments ?? 25;
    const maxAttemptsPerWindow = options.maxAttemptsPerWindow ?? 3;
    const client = options.client ?? new BedrockRuntimeClient({});

    const { windows, segmentsById } = buildTranscriptWindows(
        transcription,
        maxWindowChars,
        overlapSegments
    );

    const rawIntervals: AdInterval[] = [];
    const totalUsage: AdExtractionUsage = { inputTokens: 0, outputTokens: 0 };

    for (const window of windows) {
        const result = await extractWindowWithRetry(
            client,
            modelId,
            window,
            segmentsById,
            options.podcastTitle,
            options.episodeTitle,
            options.episodeDescription,
            maxAttemptsPerWindow
        );
        rawIntervals.push(...result.intervals);
        totalUsage.inputTokens += result.usage.inputTokens;
        totalUsage.outputTokens += result.usage.outputTokens;
    }

    const ad_intervals = normalizeAndMergeAdIntervals(rawIntervals, {
        durationSeconds: transcription.durationSeconds,
        minConfidence: options.minConfidence ?? "medium",
        minDurationSeconds: options.minDurationSeconds ?? 8.0,
        podcastTitle: options.podcastTitle,
        requireSponsorForNonDynamic: true,
    });

    return {
        ad_intervals,
        modelId,
        windowsProcessed: windows.length,
        usage: totalUsage,
    };
}
