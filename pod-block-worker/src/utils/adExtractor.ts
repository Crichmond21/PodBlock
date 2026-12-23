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
    preRollSnapSeconds?: number;
    refineBoundaries?: boolean;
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

function splitSegmentBySentences(seg: TranscriptionSegment): TranscriptionSegment[] {
    const trimmed = seg.text.trim();
    const parts = trimmed
        .split(/(?<=[.!?])\s+(?=[A-Z])/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

    if (parts.length <= 1) {
        return [seg];
    }

    // Merge tiny <6 char fragments (e.g. "Yeah.") with neighbor so lines stay meaningful
    const mergedParts: string[] = [];
    for (const part of parts) {
        if (mergedParts.length > 0 && part.length < 6) {
            mergedParts[mergedParts.length - 1] += ` ${part}`;
        } else {
            mergedParts.push(part);
        }
    }
    if (mergedParts.length <= 1) {
        return [seg];
    }

    const totalChars = mergedParts.reduce((sum, p) => sum + p.length, 0);
    const totalDur = seg.end - seg.start;
    if (totalChars <= 0 || totalDur <= 0) {
        return [seg];
    }

    const result: TranscriptionSegment[] = [];
    let cursor = seg.start;
    let consumed = 0;

    for (let i = 0; i < mergedParts.length; i++) {
        consumed += mergedParts[i].length;
        const nextEnd =
            i === mergedParts.length - 1
                ? seg.end
                : Number((seg.start + (totalDur * consumed) / totalChars).toFixed(3));
        if (nextEnd > cursor) {
            result.push({
                id: seg.id,
                start: Number(cursor.toFixed(3)),
                end: nextEnd,
                text: mergedParts[i],
            });
            cursor = nextEnd;
        }
    }

    return result.length > 0 ? result : [seg];
}

const AD_LOOP_DEDUP_MIN_RUN = 4;

function collapseWhisperRepetitionRuns(
    segments: TranscriptionSegment[]
): TranscriptionSegment[] {
    const out: TranscriptionSegment[] = [];
    let runText = "";
    let runCount = 0;

    for (const seg of segments) {
        const normalized = seg.text.trim().toLowerCase();
        if (normalized && normalized === runText) {
            runCount++;
            if (runCount <= AD_LOOP_DEDUP_MIN_RUN) {
                out.push(seg);
            }
        } else {
            runText = normalized;
            runCount = 1;
            out.push(seg);
        }
    }
    return out;
}

/**
 * Formats transcript segments as `#id [timestamp]: text` into overlapping windows bounded by
 * character count. Splits multi-sentence Whisper segments so ad boundaries land cleanly on
 * sentence starts/ends while integer segment IDs prevent timestamp drift/hallucination.
 */
export function buildTranscriptWindows(
    transcription: NormalizedTranscription,
    maxWindowChars: number = 35_000,
    overlapSegments: number = 80
): {
    windows: TranscriptWindow[];
    segmentsById: Map<number, TranscriptionSegment>;
    orderedSegments: TranscriptionSegment[];
} {
    const rawSegments: TranscriptionSegment[] = transcription.segments.filter(
        (seg) => seg.text.trim().length > 0 && seg.end > seg.start
    );

    if (rawSegments.length === 0) {
        throw new Error(
            "Cannot extract ad intervals: transcription has no timestamped segments"
        );
    }

    const hasMultipleSentences = rawSegments.some((seg) =>
        /(?<=[.!?])\s+(?=[A-Z])/.test(seg.text.trim())
    );
    const expanded: TranscriptionSegment[] = hasMultipleSentences
        ? rawSegments.flatMap(splitSegmentBySentences).map((seg, idx) => ({
              ...seg,
              id: idx,
          }))
        : rawSegments;

    const segments = collapseWhisperRepetitionRuns(expanded).map((seg, idx) => ({
        ...seg,
        id: idx,
    }));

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

    return { windows, segmentsById, orderedSegments: segments };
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
    preRollSnapSeconds?: number;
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
    const preMergeMinDuration = Math.min(2.0, minDurationSeconds);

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

        if (endSeconds - startSeconds < preMergeMinDuration) {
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

    const finalMerged = merged.filter(
        (m) => m.endSeconds - m.startSeconds >= minDurationSeconds
    );

    const preRollSnapSeconds = opts.preRollSnapSeconds ?? 0;
    if (
        preRollSnapSeconds > 0 &&
        finalMerged.length > 0 &&
        finalMerged[0].startSeconds > 0 &&
        finalMerged[0].startSeconds <= preRollSnapSeconds
    ) {
        finalMerged[0].startSeconds = 0;
    }

    return finalMerged;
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
        "ONLY mark segments that are paid sponsorships, dynamically inserted commercials, host-read ad breaks, or explicit promo reads containing a real advertiser CTA (such as a spoken website URL/domain, promo/discount code, phone number, free quote/trial/inspection offer, giveaway/Patreon link, 'sponsored by' / 'brought to you by' phrasing, or an abrupt external broadcast commercial).",
        "Dynamic/broadcast pre-roll or mid-roll ads (such as brand jingles like Coca-Cola, Hilton, PayPal, or national PSAs like FeedingAmerica.org) often appear BEFORE the hosts speak at [00:00] or interrupt conversation without host lead-in phrasing or promo codes; mark them with `adType=\"dynamic_insertion\"` and identify the brand/campaign in `sponsor`.",
        "If an interval has NO explicit advertiser CTA, broadcast commercial pitch, or sponsorship phrasing, omit it. Every `host_read`, `promo`, or `sponsor_mention` MUST identify the real advertiser in `sponsor`.",
        "Strict exclusions — NEVER mark any of the following as ads:",
        "- The podcast's own show name, title, host introductions, or episode sign-offs (e.g. 'This is [Show Name]', 'Thanks for listening', 'See you next week').",
        "- Inside jokes, sarcastic/parody 'brought to you by' shoutouts to hosts/friends/crew (e.g. 'The questions are brought to you by [co-host/staff] personally'), humorous fake business ideas, or passing jokes without a real paid third-party offer.",
        "- Hosts giving their own or a staff member's contact email (e.g. 'Sean at carsandbids.com, send us a note, we'll come review your pickup truck') asking listeners to lend vehicles or submit Q&A questions—listener/editorial outreach is NEVER an ad. Also never mark casual passing mentions of the show's own site, or bridge two distant mentions across unrelated conversation.",
        "- Normal conversation, reviews, opinions, or buying/selling/pricing advice about cars, gear, books, industries, policies, or topics related to the show—never treat hosts discussing what a vehicle or item costs or recommending a product in conversation as a paid ad.",
        "- Speculative or 'implied' CTAs from non-commercial discussion or jokes about future guests.",
        "Use Show Name, Episode Title, and Episode Description as grounding context: match transcript `[timestamp]` markers against timestamped non-sponsor chapters in Episode Description—EXCEPT note that RSS `CHAPTERS:` timestamps (such as `00:00:00`) do NOT account for dynamically inserted pre-roll or mid-roll ads, so NEVER skip a spoken `[00:00]` commercial because a static chapter starts at `00:00:00`. Conversely, explicit sponsors listed in the description confirm real sponsor reads ONLY when that sponsor/offer is actually spoken in those transcript segments (never infer or hallucinate a sponsor from metadata alone).",
        "Do NOT emit low-confidence guesses—if you are not confident a segment is a real commercial ad or sponsor read, omit it.",
        "Always check the 1–5 segments right before an ad pitch and set `startSegmentId` to the exact opening break lead-in sentence (e.g. 'Folks taking a break...', 'Support is coming in from...', 'Guys, support of the show...', 'Brought to you by...', 'Sponsored by...'), even if the sponsor pitch continues conversationally. For pre-roll ads or commercials that open with teaser stories or rhetorical questions before revealing the brand (e.g. 'Is this the coldest cold plunge...? ... Or is this Hilton?' right before 'Discover Hilton...'), set `startSegmentId` all the way back to the opening hook line (#0 if the file begins straight into a commercial before the hosts' show welcome). Similarly stop `endSegmentId` cleanly at the closing CTA/disclaimer without leaking into subsequent episode conversation.",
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

const AD_LEAD_IN_PATTERNS: RegExp[] = [
    /\b(?:folks,?\s+)?taking a break\b/i,
    /\btake a quick break\b/i,
    /\bquick break\b/i,
    /\bsupport (?:of the show )?(?:is )?coming in\b/i,
    /\bsupport for (?:this|today'?s) (?:episode|show) comes from\b/i,
    /\b(?:this|today'?s) episode is (?:brought to you|sponsored) by\b/i,
    /\bword from our sponsor/i,
    /\bthanks to our sponsor/i,
];

function snapStartSegmentToLeadIn(
    segmentsById: Map<number, TranscriptionSegment>,
    startSegId: number,
    windowStartId: number
): TranscriptionSegment {
    const baseSeg = segmentsById.get(startSegId)!;
    const minId = Math.max(windowStartId, startSegId - 4);
    let bestSeg = baseSeg;

    for (let id = startSegId - 1; id >= minId; id--) {
        const candidate = segmentsById.get(id);
        if (!candidate) continue;
        if (baseSeg.start - candidate.start > 25) break;

        const nextSeg = segmentsById.get(id + 1);
        const combined = nextSeg
            ? `${candidate.text.trim()} ${nextSeg.text.trim()}`
            : candidate.text.trim();

        // Match lead-in directly inside candidate, or starting in candidate & finishing in nextSeg
        const matchInCandidate = AD_LEAD_IN_PATTERNS.some((re) =>
            re.test(candidate.text)
        );
        const matchAcrossBoundary =
            !matchInCandidate &&
            AD_LEAD_IN_PATTERNS.some((re) => {
                const m = combined.match(re);
                return m !== null && (m.index ?? 0) < candidate.text.trim().length;
            });

        if (matchInCandidate || matchAcrossBoundary) {
            bestSeg = candidate;
        }
    }

    return bestSeg;
}

async function invokeAdExtractionPromptLoop(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    bounds: { startSegmentId: number; endSegmentId: number },
    segmentsById: Map<number, TranscriptionSegment>,
    maxTokens: number,
    maxAttempts: number,
    failureContext: string,
    buildPromptFn: (
        repairError: string | undefined,
        jsonOnlyFallback: boolean
    ) => { system: string; user: string }
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    let lastError = "";
    let useToolChoice = true;
    const totalUsage: AdExtractionUsage = { inputTokens: 0, outputTokens: 0 };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { system, user } = buildPromptFn(
            attempt > 1 ? lastError : undefined,
            !useToolChoice
        );

        const command = new ConverseCommand({
            modelId,
            system: [{ text: system }],
            messages: [{ role: "user", content: [{ text: user }] }],
            inferenceConfig: {
                temperature: 0,
                maxTokens,
            },
            ...(useToolChoice
                ? {
                      toolConfig: {
                          tools: [
                              {
                                  toolSpec: {
                                      name: TOOL_NAME,
                                      description:
                                          "Records detected advertisement intervals using exact segment IDs.",
                                      inputSchema: {
                                          json: AD_INTERVALS_JSON_SCHEMA as any,
                                      },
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
            if (
                msg.includes("ToolUse") ||
                (err instanceof Error && err.name === "ModelErrorException")
            ) {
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
        const skippedOutOfRange: string[] = [];

        for (const item of parsed.data.ad_intervals) {
            if (
                item.startSegmentId < bounds.startSegmentId ||
                item.endSegmentId > bounds.endSegmentId
            ) {
                skippedOutOfRange.push(
                    `#${item.startSegmentId}..#${item.endSegmentId}`
                );
                continue;
            }

            const rawStartSeg = segmentsById.get(item.startSegmentId);
            const endSeg = segmentsById.get(item.endSegmentId);
            if (!rawStartSeg || !endSeg) {
                skippedOutOfRange.push(
                    `#${!rawStartSeg ? item.startSegmentId : item.endSegmentId}`
                );
                continue;
            }
            const startSeg = snapStartSegmentToLeadIn(
                segmentsById,
                item.startSegmentId,
                bounds.startSegmentId
            );

            resolved.push({
                startSeconds: startSeg.start,
                endSeconds: endSeg.end,
                confidence: item.confidence,
                adType: item.adType,
                sponsor: item.sponsor,
                reason: item.reason,
            });
        }

        if (skippedOutOfRange.length > 0) {
            if (attempt < maxAttempts) {
                lastError = `Segment range ${skippedOutOfRange.join(", ")} is outside window bounds [#${bounds.startSegmentId}..#${bounds.endSegmentId}]. Every ID MUST be strictly inside [#${bounds.startSegmentId}..#${bounds.endSegmentId}]; omit or fix out-of-range items.`;
                continue;
            }
            console.warn(
                `${failureContext}: dropping out-of-bounds segment item(s) ${skippedOutOfRange.join(", ")} on final attempt (keeping ${resolved.length} valid interval(s) in [#${bounds.startSegmentId}..#${bounds.endSegmentId}]).`
            );
        }

        return {
            intervals: resolved,
            usage: totalUsage,
        };
    }

    throw new Error(
        `${failureContext} after ${maxAttempts} attempts: ${lastError}`
    );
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
    return invokeAdExtractionPromptLoop(
        client,
        modelId,
        {
            startSegmentId: window.startSegmentId,
            endSegmentId: window.endSegmentId,
        },
        segmentsById,
        4096,
        maxAttempts,
        `Ad extraction failed schema validation for window ${window.windowIndex}`,
        (repairError, jsonOnlyFallback) =>
            buildPrompts(
                window,
                podcastTitle,
                episodeTitle,
                episodeDescription,
                repairError,
                jsonOnlyFallback
            )
    );
}

const COMMERCIAL_TEXT_SIGNAL =
    /\b(?:dot\s+(?:com|org|net|io|co)|brought to you by|sponsored by|our sponsor|supporting the sponsors|support (?:of the show |for (?:this|today'?s) (?:episode|show) )?(?:is )?(?:coming in|comes from)|promo(?:\s*code)?|discount(?:\s*code)?|coupon|free (?:quote|trial|inspection|shipping)|no late fees|link in (?:the )?(?:description|show notes|bio)|check the show notes|enter to win|giveaway|patreon|subscribe to (?:it|the podcast))\b|\b[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app)\b|\b\d{1,2}\s*%\s*off\b|\$\d+\s*off\b/i;

const EMAIL_OUTREACH_PHRASE =
    /\b[A-Z][a-z]{1,15}(?:,\s*(?:he|she)'?s)?\s+at\s+[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app)\b(?!\s*(?:slash|\/))/g;
const LISTENER_OUTREACH_CONTEXT =
    /\b(?:send\s+(?:us\s+)?(?:a\s+note|an?\s+email)|email\s+(?:us|me|him|her)|come\s+review|borrow\s+one)\b/i;

function intervalHasCommercialSignal(
    segments: TranscriptionSegment[],
    interval: AdInterval
): boolean {
    if (interval.adType === "dynamic_insertion") {
        return true;
    }
    const rawText = segments
        .filter(
            (s) => s.end > interval.startSeconds && s.start < interval.endSeconds
        )
        .map((s) => s.text)
        .join(" ");
    const text = LISTENER_OUTREACH_CONTEXT.test(rawText)
        ? rawText.replace(EMAIL_OUTREACH_PHRASE, " ")
        : rawText;
    return COMMERCIAL_TEXT_SIGNAL.test(text);
}

function formatSponsorsSummaryForRefinement(
    episodeDescription?: string
): string | undefined {
    if (!episodeDescription) return undefined;
    const withoutChapters = episodeDescription.split(/\bCHAPTERS:\s*/i)[0].trim();
    if (!withoutChapters) return undefined;
    return withoutChapters.slice(0, 1000);
}

function buildIntervalRefinementPrompt(
    podWindow: TranscriptWindow,
    interval: AdInterval,
    podcastTitle?: string,
    episodeTitle?: string,
    episodeDescription?: string,
    repairError?: string,
    jsonOnlyFallback: boolean = false
): { system: string; user: string } {
    const isDynamic = interval.adType === "dynamic_insertion";
    const system = isDynamic
        ? [
              "You are trimming the exact start and end boundaries of ONE dynamically inserted external broadcast commercial (`dynamic_insertion`).",
              "External dynamic commercials often start with 1–6 teaser or jingle lines BEFORE naming the brand (e.g. 'Finish your essay a day early... Finally folded that laundry... Parallel parked on the first try... celebrate with an ice-cold Coca-Cola!').",
              "However, external dynamic commercials NEVER include the podcast hosts' conversation, inside jokes, merch banter, or episode sign-offs ('Goodbye, everyone', 'Goodbye', 'Bye-bye') right before the commercial starts.",
              "Rules:",
              "1. Include ALL opening teaser/jingle lines belonging to the external commercial itself (walking backward if Pass 1 caught only the brand tagline), while STRICTLY stopping after any preceding host conversation, inside jokes, or 'Goodbye' sign-offs.",
              "2. Set `endSegmentId` cleanly to include the final tagline/CTA line at the closing edge of the external commercial (e.g. 'Enjoy Coca-Cola!', 'Visit FeedingAmerica.org/holiday'), stopping before any host talk afterward.",
              "3. Keep `adType=\"dynamic_insertion\"` and identify the external brand/campaign in `sponsor`.",
              `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
          ].join("\n")
        : [
              "You are refining the exact start and end segment boundaries of ONE confirmed podcast advertisement.",
              "Host-read ads VERY OFTEN begin with a 15–45 second personal story, thematic contrast setup, anecdote, teaser question, or transition BEFORE the sponsor or URL is named (e.g. 'We talk a lot on the show about [topic]... but when [event], it hit me...', 'Everybody's got that one person they can never shop for...', 'Here's something that never made sense to me about regular car insurance...', 'If you're listing a car on...', 'Folks taking a break...').",
              "Rules for returning the refined `ad_intervals` array (containing this advertisement cleanly):",
              "1. Walk BACKWARD line by line before the confirmed sponsor pitch to find the EXACT FIRST sentence where the previous episode topic finishes (often signaled by a short wrap-up reaction like 'Crazy. Yikes.', 'Yeah.', 'Anyway.') and the host begins this ad's opening hook, thematic contrast setup, story, or transition. ALWAYS include the entire setup monologue even when it references show topics/cars/jokes as a lead-in contrast before naming the sponsor (for instance, 'We talk a lot on the show about protecting our cars... but when X happened, it hit me — the thing I need to look after isn't just in the garage').",
              "2. Walk FORWARD to the exact closing sentence of this ad (URL, promo code, 'terms and conditions apply', 'thanks for supporting...') right BEFORE episode content begins. If a second paid sponsor read begins immediately back-to-back with no episode conversation in between, extend through (or emit) that second sponsor read too until episode conversation resumes.",
              "3. First verify this zoomed window is genuinely a paid ad or external promotion. Return an EMPTY `ad_intervals` array [] if it is a FALSE POSITIVE—for example: hosts sharing an editorial email asking listeners to write in or lend a vehicle for review (e.g. 'Sean at carsandbids.com, send us a note, we'll come review your pickup truck'), hosts joking that Q&A is 'brought to you by [co-host] personally', brief passing mentions of their own site during Q&A, or if no real product/service sponsor is actually pitched.",
              "4. If the confirmed item includes normal episode discussion or a joke transition right after a genuine sponsor pitch, STOP `endSegmentId` immediately after the genuine sponsor pitch.",
              "5. IMPORTANT — Do NOT swallow prior episode discussion! Multi-host conversation still debating the previous news story, car review, travel, or Q&A belongs to the episode. Start `startSegmentId` cleanly at the very first sentence of the ad's own transition, hook, or thematic setup monologue after the prior topic wraps up.",
              "6. If the Pass-1 range accidentally spans across unrelated episode discussion or an editorial shoutout (such as hosts giving an email to borrow a listener's car for a review) alongside a separate sponsor read, return ONLY the genuine advertisement interval(s) and exclude the unrelated conversation or editorial shoutout.",
              `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
          ].join("\n");

    const sponsorContext = isDynamic
        ? undefined
        : formatSponsorsSummaryForRefinement(episodeDescription);
    const lines = [
        podcastTitle ? `Show Name: ${podcastTitle}` : null,
        episodeTitle ? `Episode Title: ${episodeTitle}` : null,
        sponsorContext ? `Episode Sponsor Context: ${sponsorContext}` : null,
        `Confirmed Ad to Refine: sponsor="${interval.sponsor ?? "unknown"}", currently marked around ${formatSegmentTimestamp(interval.startSeconds)}–${formatSegmentTimestamp(interval.endSeconds)} (${interval.reason})`,
        `Zoomed Transcript Window (segments #${podWindow.startSegmentId}..#${podWindow.endSegmentId}):`,
        "",
        podWindow.text,
    ].filter((v): v is string => v !== null);

    if (repairError) {
        lines.push(
            "",
            jsonOnlyFallback
                ? `Respond ONLY with raw JSON { "ad_intervals": [...] }. Previous error: ${repairError}`
                : `Previous output failed validation (${repairError}). Fix and call ${TOOL_NAME} again.`
        );
    }

    return { system, user: lines.join("\n") };
}

async function refineSingleIntervalBoundaries(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    interval: AdInterval,
    orderedSegments: TranscriptionSegment[],
    segmentsById: Map<number, TranscriptionSegment>,
    podcastTitle: string | undefined,
    episodeTitle: string | undefined,
    episodeDescription: string | undefined,
    maxAttempts: number
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    const sliceStart = Math.max(0, interval.startSeconds - 45);
    const sliceEnd = interval.endSeconds + 65;
    const windowSegments = orderedSegments.filter(
        (s) => s.end >= sliceStart && s.start <= sliceEnd
    );
    if (windowSegments.length === 0) {
        return { intervals: [interval], usage: { inputTokens: 0, outputTokens: 0 } };
    }

    const podWindow: TranscriptWindow = {
        windowIndex: 0,
        startSegmentId: windowSegments[0].id,
        endSegmentId: windowSegments[windowSegments.length - 1].id,
        startSeconds: windowSegments[0].start,
        endSeconds: windowSegments[windowSegments.length - 1].end,
        text: windowSegments
            .map(
                (seg) =>
                    `#${seg.id} [${formatSegmentTimestamp(seg.start)}]: ${seg.text.trim()}`
            )
            .join("\n"),
    };

    try {
        const result = await invokeAdExtractionPromptLoop(
            client,
            modelId,
            {
                startSegmentId: podWindow.startSegmentId,
                endSegmentId: podWindow.endSegmentId,
            },
            segmentsById,
            2048,
            maxAttempts,
            "Boundary refinement failed",
            (repairError, jsonOnlyFallback) =>
                buildIntervalRefinementPrompt(
                    podWindow,
                    interval,
                    podcastTitle,
                    episodeTitle,
                    episodeDescription,
                    repairError,
                    jsonOnlyFallback
                )
        );

        // Trust Pass 2 when it explicitly rejects a zoomed window as a false positive (e.g. listener
        // email outreach or passing banter) instead of reverting to the raw Pass-1 interval.
        if (result.intervals.length === 0) {
            return { intervals: [], usage: result.usage };
        }

        const overlapsOriginal = result.intervals.some(
            (r) =>
                r.endSeconds > interval.startSeconds &&
                r.startSeconds < interval.endSeconds
        );
        if (!overlapsOriginal) {
            return {
                intervals: [interval, ...result.intervals],
                usage: result.usage,
            };
        }

        return result;
    } catch {
        return { intervals: [interval], usage: { inputTokens: 0, outputTokens: 0 } };
    }
}

function buildOpeningPreRollPrompt(
    openingWindow: TranscriptWindow,
    podcastTitle?: string,
    episodeTitle?: string,
    repairError?: string,
    jsonOnlyFallback: boolean = false
): { system: string; user: string } {
    const system = [
        "You are checking ONLY the opening ~2 minutes of a podcast audio file for dynamically inserted pre-roll commercials or third-party broadcast spots.",
        "Podcasters using dynamic ad insertion (DAI) often have 15–90 seconds of unrelated external brand commercials, jingles, or PSAs (e.g. Coca-Cola, Hilton, PayPal, FeedingAmerica.org, insurance/auto spots, podcast network promos) spliced at [00:00] BEFORE the hosts start the episode.",
        "Mark ALL pre-roll commercial advertisements, broadcast PSAs, or explicit third-party sponsor spots starting at [00:00] before the hosts begin talking (`adType=\"dynamic_insertion\"` for external broadcast commercials, brand jingles like 'Enjoy Coca-Cola!', or PSAs even if NO website URL or promo code is spoken; `host_read` if a host reads a paid third-party sponsor spot right at the start).",
        "STRICT EXCLUSIONS — Return an EMPTY `ad_intervals` array if the file begins directly with:",
        "- Hosts introducing the podcast, themselves, guests, or today's episode topic (e.g. 'This is [Show Name]', 'Welcome to...', 'Welcome back...', 'I'm Matt', casual opening banter).",
        "- A preview clip or normal episode conversation without a third-party advertiser.",
        "Always start at `#0` if the very first line is part of an opening commercial, and stop `endSegmentId` immediately BEFORE the hosts begin the episode topic/greeting.",
        `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
    ].join("\n");

    const lines = [
        podcastTitle ? `Show Name: ${podcastTitle}` : null,
        episodeTitle ? `Episode Title: ${episodeTitle}` : null,
        `Opening Transcript (segments #${openingWindow.startSegmentId}..#${openingWindow.endSegmentId}):`,
        "",
        openingWindow.text,
    ].filter((v): v is string => v !== null);

    if (repairError) {
        lines.push(
            "",
            jsonOnlyFallback
                ? `Respond ONLY with raw JSON { "ad_intervals": [...] }. Previous error: ${repairError}`
                : `Previous output failed validation (${repairError}). Fix and call ${TOOL_NAME} again.`
        );
    }

    return { system, user: lines.join("\n") };
}

/**
 * Runs a focused Pass-2 pre-roll scan on the first ~2 minutes when Pass 1 missed
 * any early ad, catching external DAI jingles/PSAs masked by static 00:00 RSS chapters.
 */
async function detectOpeningDynamicPreRoll(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    orderedSegments: TranscriptionSegment[],
    segmentsById: Map<number, TranscriptionSegment>,
    podcastTitle: string | undefined,
    episodeTitle: string | undefined,
    maxAttempts: number
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    const openingSegments = orderedSegments
        .filter((s) => s.start < 150)
        .slice(0, 50);
    if (openingSegments.length === 0) {
        return { intervals: [], usage: { inputTokens: 0, outputTokens: 0 } };
    }

    const openingWindow: TranscriptWindow = {
        windowIndex: 0,
        startSegmentId: openingSegments[0].id,
        endSegmentId: openingSegments[openingSegments.length - 1].id,
        startSeconds: openingSegments[0].start,
        endSeconds: openingSegments[openingSegments.length - 1].end,
        text: openingSegments
            .map(
                (seg) =>
                    `#${seg.id} [${formatSegmentTimestamp(seg.start)}]: ${seg.text.trim()}`
            )
            .join("\n"),
    };

    try {
        return await invokeAdExtractionPromptLoop(
            client,
            modelId,
            {
                startSegmentId: openingWindow.startSegmentId,
                endSegmentId: openingWindow.endSegmentId,
            },
            segmentsById,
            1024,
            maxAttempts,
            "Opening pre-roll detection failed",
            (repairError, jsonOnlyFallback) =>
                buildOpeningPreRollPrompt(
                    openingWindow,
                    podcastTitle,
                    episodeTitle,
                    repairError,
                    jsonOnlyFallback
                )
        );
    } catch {
        return { intervals: [], usage: { inputTokens: 0, outputTokens: 0 } };
    }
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
    const overlapSegments = options.overlapSegments ?? 80;
    const maxAttemptsPerWindow = options.maxAttemptsPerWindow ?? 3;
    const refineBoundaries = options.refineBoundaries ?? true;
    const client = options.client ?? new BedrockRuntimeClient({});

    const { windows, segmentsById, orderedSegments } = buildTranscriptWindows(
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

    const minDurationSeconds = options.minDurationSeconds ?? 16.0;

    // Keep Pass-1 minDuration lenient (5s) so Pass 2 can expand short DAI/tagline hits backward
    // into their jingle/story hooks before enforcing the full 16s minimum duration post-Pass-2.
    const pass1MinDuration = refineBoundaries
        ? Math.min(5.0, minDurationSeconds)
        : minDurationSeconds;

    const filteredPass1 = normalizeAndMergeAdIntervals(
        rawIntervals.filter((interval) =>
            intervalHasCommercialSignal(orderedSegments, interval)
        ),
        {
            durationSeconds: transcription.durationSeconds,
            minConfidence: options.minConfidence ?? "medium",
            minDurationSeconds: pass1MinDuration,
            mergeGapSeconds: 6.0,
            podcastTitle: options.podcastTitle,
            requireSponsorForNonDynamic: true,
        }
    );

    let finalRaw = filteredPass1;
    if (refineBoundaries) {
        const refinedList: AdInterval[] = [];
        if (
            !filteredPass1.some((i) => i.startSeconds <= 5) &&
            orderedSegments.length > 0 &&
            orderedSegments[0].start < 45
        ) {
            const preRoll = await detectOpeningDynamicPreRoll(
                client,
                modelId,
                orderedSegments,
                segmentsById,
                options.podcastTitle,
                options.episodeTitle,
                maxAttemptsPerWindow
            );
            refinedList.push(...preRoll.intervals);
            totalUsage.inputTokens += preRoll.usage.inputTokens;
            totalUsage.outputTokens += preRoll.usage.outputTokens;
        }
        for (const interval of filteredPass1) {
            // Preserve 0:00 pre-roll dynamic insertions directly; refine mid/post-roll DAI
            // only via the strict dynamic trimmer so host sign-offs aren't pulled in.
            if (interval.adType === "dynamic_insertion" && interval.startSeconds === 0) {
                refinedList.push(interval);
                continue;
            }
            const refined = await refineSingleIntervalBoundaries(
                client,
                modelId,
                interval,
                orderedSegments,
                segmentsById,
                options.podcastTitle,
                options.episodeTitle,
                options.episodeDescription,
                maxAttemptsPerWindow
            );
            refinedList.push(...refined.intervals);
            totalUsage.inputTokens += refined.usage.inputTokens;
            totalUsage.outputTokens += refined.usage.outputTokens;
        }
        finalRaw = refinedList.filter((interval) =>
            intervalHasCommercialSignal(orderedSegments, interval)
        );
    }

    const ad_intervals = normalizeAndMergeAdIntervals(finalRaw, {
        durationSeconds: transcription.durationSeconds,
        minConfidence: options.minConfidence ?? "medium",
        minDurationSeconds,
        mergeGapSeconds: 6.0,
        podcastTitle: options.podcastTitle,
        requireSponsorForNonDynamic: true,
        preRollSnapSeconds: options.preRollSnapSeconds ?? 25,
    });

    return {
        ad_intervals,
        modelId,
        windowsProcessed: windows.length,
        usage: totalUsage,
    };
}
