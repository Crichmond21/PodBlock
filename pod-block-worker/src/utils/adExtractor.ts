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

export const DEFAULT_AD_EXTRACTION_MODEL_ID = "us.amazon.nova-2-lite-v1:0";
export const DEFAULT_AD_REFINEMENT_MODEL_ID = "us.amazon.nova-pro-v1:0";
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
    refinementModelId?: string;
    podcastTitle?: string;
    episodeTitle?: string;
    episodeDescription?: string;
    minConfidence?: AdInterval["confidence"];
    minDurationSeconds?: number;
    maxWindowChars?: number;
    overlapSegments?: number;
    maxAttemptsPerWindow?: number;
    preRollSnapSeconds?: number;
    postRollSnapSeconds?: number;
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
                            "INCLUSIVE segment ID of the LAST line that is still part of the advertisement (NEVER the first line of resumed episode talk/narration after the ad); must be >= startSegmentId.",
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
    maxWindowChars: number = 18_000,
    overlapSegments: number = 45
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

function mergeSponsorNames(a?: string, b?: string): string | undefined {
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const raw of [a, b]) {
        if (!raw) continue;
        for (const token of raw.split(",")) {
            const trimmed = token.trim();
            if (!trimmed) continue;
            const key = trimmed.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                parts.push(trimmed);
            }
        }
    }
    return parts.length > 0 ? parts.join(", ") : undefined;
}

export interface NormalizeAdIntervalsOptions {
    durationSeconds?: number;
    mergeGapSeconds?: number;
    minDurationSeconds?: number;
    minConfidence?: AdInterval["confidence"];
    podcastTitle?: string;
    requireSponsorForNonDynamic?: boolean;
    requireSponsor?: boolean;
    preRollSnapSeconds?: number;
    postRollSnapSeconds?: number;
    lastSpokenEndSeconds?: number;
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
        if (opts.requireSponsor && !sponsor) {
            continue;
        }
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
        prev.sponsor = mergeSponsorNames(prev.sponsor, current.sponsor);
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

    const postRollSnapSeconds = opts.postRollSnapSeconds ?? 0;
    if (
        postRollSnapSeconds > 0 &&
        typeof durationSeconds === "number" &&
        durationSeconds > 0 &&
        finalMerged.length > 0
    ) {
        const last = finalMerged[finalMerged.length - 1];
        const remaining = durationSeconds - last.endSeconds;
        const noSpokenAfter =
            opts.lastSpokenEndSeconds === undefined ||
            last.endSeconds >= opts.lastSpokenEndSeconds - 0.5;
        if (remaining > 0 && remaining <= postRollSnapSeconds && noSpokenAfter) {
            last.endSeconds = Number(durationSeconds.toFixed(3));
        }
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
        "You are a high-precision podcast audio editor detecting commercial advertisements to remove from episode audio.",
        "False positives delete genuine episode conversation. Many podcast episodes contain ZERO ads—returning an empty `ad_intervals` array is normal and expected when no ads appear.",
        "Each line begins with `#id [timestamp]: text`.",
        "Emit ONE SEPARATE item in `ad_intervals` for EACH distinct advertisement, paid sponsorship, or external podcast cross-promo. NEVER bridge across episode conversation between two separate ad breaks.",
        "Mark ALL of the following real advertisement types:",
        "1. External dynamic/broadcast commercials (`adType=\"dynamic_insertion\"`): brand jingles, national campaigns, auto/retail dealer spots ('Visit your local ... dealer', 'See retailer for details'), or PSAs—often spliced at [0:00] before the hosts speak, mid-roll, or post-roll without host lead-ins.",
        "2. Host-read sponsor spots (`adType=\"host_read\"`): paid product, service, or Patreon/membership reads containing an advertiser CTA (spoken URL/domain, promo/discount code, phone number, app download, free quote/trial/inspection offer, giveaway/Patreon link, or 'sponsored by' / 'brought to you by' phrasing).",
        "3. External podcast cross-promos and show trailers (`adType=\"promo\"` or `adType=\"host_read\"`): either a host read or an inserted clip from another show's host pitching a DIFFERENT podcast, ending with CTAs like 'wherever you get your podcasts', 'search for [Show] in your podcast app', or 'follow/listen on Apple Podcasts or Spotify'. Identify the promoted show name in `sponsor`.",
        "4. Stacked multi-ad breaks: pre-roll and mid-roll breaks very often contain 2–3 distinct commercials or sponsor reads back-to-back with ZERO episode content between them. Check immediately before and after every ad you spot and emit EVERY consecutive ad in the break separately—never stop after only the first spot.",
        "If an interval has NO explicit advertiser CTA, external podcast cross-promo CTA, broadcast commercial pitch, or sponsorship phrasing, omit it. Every `host_read`, `promo`, or `sponsor_mention` MUST identify the real advertiser or promoted external show in `sponsor`.",
        "Strict exclusions — NEVER mark any of the following as ads:",
        "- The podcast's own show name, title, host introductions, or episode sign-offs (e.g. 'This is [Show Name]', 'Welcome to...', 'Thanks for listening', 'See you next week').",
        "- Inside jokes, sarcastic/parody 'brought to you by' shoutouts to hosts/friends/crew, humorous fake business ideas, or passing banter/shoutouts to public figures without a real paid offer or external CTA.",
        "- Editorial listener outreach where hosts give a show/staff email asking listeners to submit questions, tips, case suggestions, or vehicles for review—listener/editorial outreach is NEVER an ad.",
        "- Normal conversation, reviews, opinions, news, or buying/pricing discussions about cars, tech, AI, companies, books, movies, or policies—never treat hosts discussing a brand or topic in conversation as a paid ad.",
        "- Speculative or 'implied' CTAs from non-commercial discussion.",
        "Use Show Name, Episode Title, and Episode Description as grounding context: match transcript `[timestamp]` markers against non-sponsor chapters—EXCEPT note that RSS `CHAPTERS:` timestamps (such as `00:00:00`) do NOT account for dynamically inserted pre-roll or mid-roll ads, so NEVER skip a spoken `[0:00]` commercial because a static chapter starts at `00:00:00`. Conversely, explicit sponsors listed in the description confirm real sponsor reads ONLY when that sponsor/offer is actually spoken in those transcript segments (never hallucinate a sponsor from metadata alone).",
        "Do NOT emit low-confidence guesses—if you are not confident a segment is a real commercial ad or sponsor read, omit it.",
        "Always check the 1–5 segments right before an ad pitch and set `startSegmentId` to the exact opening hook, teaser question, personal setup, or break lead-in sentence (e.g. 'Taking a break...', 'Support comes from...', 'Brought to you by...', or an opening rhetorical question/anecdote that transitions straight into the pitch). Set `startSegmentId` to `#0` if the file begins straight into a commercial before the hosts' welcome. Similarly check 1–3 lines after a spoken URL/CTA so `endSegmentId` includes any trailing URL continuation, follow-up CTA, or disclaimer without leaking into subsequent episode conversation.",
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

const AD_CLOSING_TAIL_PATTERNS: RegExp[] = [
    /^(?:slash|\/)\s+/i,
    /\b(?:link is in the show notes|check the show notes|terms (?:and conditions )?apply|rates may vary|see (?:retailer|dealer) for .{0,25}details)\b/i,
    /^(?:(?:again,?\s+)?that'?s|enjoy|check out|visit|try|go to|learn more at)\b/i,
];

const STANDALONE_CLOSING_URL_OR_CODE =
    /^(?:(?:again,?\s+)?(?:that'?s\s+|at\s+)?)?(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\s*(?:\.|dot\s+)(?:com|org|net|io|co|fm|ai|skin|app|to)|(?:[A-Za-z]-){2,}[A-Za-z]\.(?:com|org|net|io|co|fm|ai))\s*(?:\/|slash\b)|^(?:(?:again,?\s+)?(?:use\s+|with\s+|enter\s+)?(?:promo|discount|offer)\s*code\b|code\s+[a-z0-9-]+(?:\s+for\b|[.,!?]*$))/i;

const SPONSOR_CLOSING_SIGNAL =
    /\b(?:[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app|to)|dot\s+(?:com|org|net|io|co|fm|ai)|(?:promo|discount|offer)?\s*code\b|(?:[A-Za-z]-){2,}[A-Za-z])\b/i;

const RESUMED_CONTENT_OPENER =
    /^(?:here'?s|next question|now,?\s|so,?\s+(?:this week|anyway)|back at|on the morning|welcome\b|hello\b)/i;

function snapEndSegmentToClosingCta(
    segmentsById: Map<number, TranscriptionSegment>,
    endSegId: number,
    windowEndId: number,
    sponsor?: string
): TranscriptionSegment {
    let bestSeg = segmentsById.get(endSegId)!;

    // 1. Finish an open mid-sentence Whisper split (e.g. "Most AI tools are still answering questions"
    //    followed by "while perplexity computer is completing full projects.")
    for (let step = 0; step < 2 && bestSeg.id < windowEndId; step++) {
        const nextSeg = segmentsById.get(bestSeg.id + 1);
        if (!nextSeg) break;
        if (nextSeg.start - bestSeg.end > 1.5) break;
        if (nextSeg.end - nextSeg.start > 10) break;

        const currTrimmed = bestSeg.text.trim();
        const nextTrimmed = nextSeg.text.trim();
        const currEndsOpen =
            currTrimmed.length > 0 && !/[.!?]["')\]]*$/.test(currTrimmed);
        const nextStartsLower = /^[a-z]/.test(nextTrimmed);

        if (currEndsOpen && nextStartsLower) {
            bestSeg = nextSeg;
        } else {
            break;
        }
    }

    const sponsorTokens = (sponsor ?? "")
        .split(/[,;&/]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 3);

    for (let step = 0; step < 2 && bestSeg.id < windowEndId; step++) {
        const nextSeg = segmentsById.get(bestSeg.id + 1);
        if (!nextSeg) break;
        if (nextSeg.start - bestSeg.end > 1.5) break;
        if (nextSeg.end - nextSeg.start > 12) break;

        const nextTrimmed = nextSeg.text.trim();
        if (
            LISTENER_OUTREACH_CONTEXT.test(nextTrimmed) ||
            nextTrimmed.search(EMAIL_OUTREACH_PHRASE) !== -1
        ) {
            break;
        }

        const nextLower = nextTrimmed.toLowerCase();
        const matchesClosingPattern = AD_CLOSING_TAIL_PATTERNS.some((re) =>
            re.test(nextTrimmed)
        );
        const mentionsSponsor = sponsorTokens.some((tok) =>
            nextLower.includes(tok)
        );

        // Extend into a short trailing disclaimer/URL/code repeat directly, or into a
        // short closing tagline/URL/spelling line ("Check out Claude Pro...",
        // "That's Drive with Jim Farley.", "Mazehq.com slash darknet.") when it also
        // echoes the sponsor name and does not open resumed show conversation.
        const isUnambiguousTail =
            /^(?:slash|\/)\s+/i.test(nextTrimmed) ||
            /\b(?:link is in the show notes|check the show notes|terms (?:and conditions )?apply|rates may vary|see (?:retailer|dealer) for .{0,25}details|subscribe\s+(?:today|now)|wherever you (?:get|listen to)(?: your)? podcasts?)\b/i.test(
                nextTrimmed
            ) ||
            (nextTrimmed.length <= 90 &&
                STANDALONE_CLOSING_URL_OR_CODE.test(nextTrimmed));

        const isSponsorEchoTail =
            mentionsSponsor &&
            nextTrimmed.length <= 100 &&
            !RESUMED_CONTENT_OPENER.test(nextTrimmed) &&
            (matchesClosingPattern || SPONSOR_CLOSING_SIGNAL.test(nextTrimmed));

        if (isUnambiguousTail || isSponsorEchoTail) {
            bestSeg = nextSeg;
        } else {
            break;
        }
    }

    return bestSeg;
}

function snapStartSegmentToLeadIn(
    segmentsById: Map<number, TranscriptionSegment>,
    startSegId: number,
    windowStartId: number
): TranscriptionSegment {
    const baseSeg = segmentsById.get(startSegId)!;

    // 1. Never start mid-sentence across a Whisper segment split: walk back while the
    //    current segment starts with a lowercase continuation or the prior segment lacks
    //    terminal punctuation (within a tight 1.5s gap and at most 15s / 4 segments).
    let sentenceStartId = startSegId;
    let sentenceStartSeg = baseSeg;
    for (let steps = 0; steps < 4 && sentenceStartId > windowStartId; steps++) {
        const prev = segmentsById.get(sentenceStartId - 1);
        if (!prev) break;
        if (sentenceStartSeg.start - prev.end > 1.5) break;
        if (baseSeg.start - prev.start > 15) break;

        const currTrimmed = sentenceStartSeg.text.trim();
        const prevTrimmed = prev.text.trim();
        const currStartsLower = /^[a-z]/.test(currTrimmed);
        const prevEndsOpen =
            prevTrimmed.length > 0 && !/[.!?]["')\]]*$/.test(prevTrimmed);

        if (currStartsLower || prevEndsOpen) {
            sentenceStartId = prev.id;
            sentenceStartSeg = prev;
        } else {
            break;
        }
    }

    const minId = Math.max(windowStartId, sentenceStartId - 4);
    let bestSeg = sentenceStartSeg;

    for (let id = sentenceStartId - 1; id >= minId; id--) {
        const candidate = segmentsById.get(id);
        if (!candidate) continue;
        if (sentenceStartSeg.start - candidate.start > 25) break;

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
            const snappedEndSeg = snapEndSegmentToClosingCta(
                segmentsById,
                item.endSegmentId,
                bounds.endSegmentId,
                item.sponsor
            );

            resolved.push({
                startSeconds: startSeg.start,
                endSeconds: snappedEndSeg.end,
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
    /\b(?:dot\s+(?:com|org|net|io|co)|brought to you by|sponsored by|our sponsor|supporting the sponsors|this episode'?s sponsors|support (?:of the show |for (?:this|today'?s) (?:episode|show) )?(?:is )?(?:coming in|comes from)|promo(?:\s*code)?|discount(?:\s*code)?|coupon|free (?:quote|trial|inspection|shipping)|no late fees|link in (?:the )?(?:description|show notes|bio)|check the show notes|enter to win|giveaway|patreon|subscribe (?:today|now|to (?:it|the podcast))|wherever you (?:get|listen to)(?: your)? podcasts?|(?:in|on|and) your podcast app|apple podcasts|on spotify|visit your local .{1,40}dealer|see (?:retailer|dealer) for .{0,25}details|download the .{1,30}app|try (?:it|.{1,35}) (?:for free|today)|learn more at|call (?:1[- ]?)?(?:800|888|877|866|855|844|833))\b|\b(?:search for|follow|listen to)\b[^.!?]{0,80}\bpodcast\b|\b[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app)\b|\b\d{1,2}\s*%\s*off\b|\$\d+\s*off\b/i;

const EMAIL_OUTREACH_PHRASE =
    /\b[A-Z][a-z]{1,15}(?:,\s*(?:he|she)'?s)?\s+at\s+[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app)\b(?!\s*(?:slash|\/))/g;
const LISTENER_OUTREACH_CONTEXT =
    /\b(?:send\s+(?:us\s+)?(?:a\s+note|an?\s+email)|email\s+(?:us|me|him|her)|come\s+review|borrow\s+one)\b/i;

function sponsorConfirmedInDescription(
    sponsor: string | undefined,
    intervalText: string,
    episodeDescription: string | undefined,
    podcastTitle: string | undefined
): boolean {
    if (!sponsor || !episodeDescription) return false;
    const sponsorSection = formatSponsorsSummaryForRefinement(episodeDescription);
    if (!sponsorSection) return false;

    const descLower = sponsorSection.toLowerCase();
    const textLower = intervalText.toLowerCase();
    const showLower = podcastTitle?.trim().toLowerCase() ?? "";

    // Require sponsor-like context in description (URL or explicit sponsor header)
    const hasDescCommercialContext =
        /\b(?:sponsors?|#ad|promo|discount|https?:\/\/|[a-z0-9-]+\.(?:com|org|net|io|co|ai|to)\/)\b/i.test(
            sponsorSection
        );
    if (!hasDescCommercialContext) return false;

    const candidates = sponsor
        .split(/[,;&/]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 4 && s !== showLower);

    return candidates.some((cand) => {
        if (descLower.includes(cand) && textLower.includes(cand)) {
            return true;
        }
        // Match multi-word sponsor names by significant tokens (e.g. "Drive with Jim Farley" vs "Drive w/ Jim Farley")
        const tokens = cand.split(/\s+/).filter((t) => t.length >= 4 && !/^(?:with|from|this|that|your|show|podcast)$/.test(t));
        return (
            tokens.length >= 2 &&
            tokens.every((t) => descLower.includes(t) && textLower.includes(t))
        );
    });
}

function intervalHasCommercialSignal(
    segments: TranscriptionSegment[],
    interval: AdInterval,
    episodeDescription?: string,
    podcastTitle?: string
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
    if (COMMERCIAL_TEXT_SIGNAL.test(text)) {
        return true;
    }
    return sponsorConfirmedInDescription(
        interval.sponsor,
        text,
        episodeDescription,
        podcastTitle
    );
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
    const isPreRoll = interval.startSeconds <= 5;
    const system = isDynamic
        ? [
              "You are refining the exact start and end segment boundaries of a dynamically inserted external broadcast commercial (`dynamic_insertion`) in this zoomed transcript slice.",
              "External dynamic commercials VERY OFTEN start 1–6 lines BEFORE the brand is named—with a jingle, teaser question, or a stranger's first-person testimonial story ('I've grown up here...', 'This is [Name], owner of...'). They also often end with 1–2 closing tagline, product plug, or warranty/legal disclaimer lines AFTER the spoken URL.",
              "CRITICAL: External dynamic commercials NEVER include the podcast hosts' show welcome ('Hello and welcome to...', 'Welcome back to...'), episode conversation, Q&A, trivia, case narration, or episode sign-offs ('Goodbye', 'See you next week'). NEVER extend into episode content or bridge across episode content between two separate ad breaks!",
              "Rules:",
              "1. Walk BACKWARD line-by-line from where the brand is named to the exact first sentence of this commercial's jingle, teaser, first-person testimonial story, or sponsor break bumper—stopping STRICTLY after any preceding host talk, narration, or sign-off.",
              "2. Walk FORWARD only to the VERY LAST closing tagline, follow-up CTA, or warranty/legal disclaimer line of this commercial (e.g. 'Enjoy ...!', 'Check out ... to go further.', 'See retailer for warranty details.'), stopping STRICTLY before episode talk/welcome resumes.",
              isPreRoll
                  ? "3. This is a PRE-ROLL starting at [0:00]. Inspect every segment from #0 right up until the hosts greet listeners ('Hello and welcome...', 'Welcome back...'). Pre-rolls often stack 2–3 commercials back-to-back (including first-person customer stories whose brand name may be slightly misspelled before a .com URL)—emit EACH back-to-back pre-roll commercial separately and stop right BEFORE the hosts' welcome."
                  : "3. If a DIFFERENT commercial or paid sponsor read touches this ad IMMEDIATELY back-to-back with ZERO episode talk between them, emit that adjacent ad as a SEPARATE object in `ad_intervals` with its own `sponsor` name. NEVER bridge across episode conversation, Q&A, or narration!",
              "4. Identify each ad's exact `sponsor` brand name cleanly.",
              `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
          ].join("\n")
        : [
              "You are refining the exact start and end segment boundaries of a confirmed podcast ad break in this zoomed transcript slice.",
              "Host-read ads and external podcast promos VERY OFTEN begin 1–5 lines BEFORE the sponsor or show name is mentioned—with an abrupt topic shift into an opening hook, rhetorical question, pop-culture joke lead-in, personal anecdote, thematic contrast setup, or break transition.",
              "CRITICAL: `endSegmentId` is INCLUSIVE—STOP IMMEDIATELY after the ad's VERY LAST CTA, repeated closing URL/domain, spelling, tagline, or disclaimer sentence (e.g. 'Link is in the show notes.', 'That's [Show].', 'Slash [handle].', or a repeated closing URL like 'brand.com slash show.'). NEVER drop a final repeated URL/code line, NEVER extend `endSegmentId` into the next host question, Q&A, trivia, or case narration, and NEVER bridge across episode content between two separate ad breaks!",
              "Rules for returning the refined `ad_intervals` array:",
              "1. Walk BACKWARD line-by-line BEFORE the sponsor/show name to find the exact first sentence where the prior episode topic finishes and this ad's opening hook, rhetorical question, joke lead-in, personal story, or break transition begins. NEVER start on a pivot line like 'That's why I'm hooked on/love/use [Brand]' or 'That's where [Brand] comes in'—walk backward past the entire problem/anecdote monologue leading into that pivot (even if the anecdote mentions the show's own topic) without pulling in prior multi-host discussion.",
              "2. Walk FORWARD through the VERY LAST closing CTA, repeated URL/domain line ('brand.com slash show.'), spelling, promo-code reminder, or disclaimer line of this ad, stopping STRICTLY BEFORE genuine episode conversation/narration/questions resume.",
              "3. NEVER drop a back-to-back 2nd or 3rd sponsor read! If a DIFFERENT paid sponsor read, dynamic commercial, or external podcast promo touches this ad IMMEDIATELY back-to-back with ZERO episode conversation between them (even if Pass 1 only named the first sponsor), emit it as a SEPARATE object in `ad_intervals` with its own `sponsor` name (including its own opening hook and closing CTA). NEVER bridge across episode talk or Q&A!",
              "4. First verify this zoomed window is genuinely a paid ad, sponsor read, or external podcast promo. Return an EMPTY `ad_intervals` array [] if it is a FALSE POSITIVE—for example: hosts sharing an editorial email asking listeners to submit questions, tips, or vehicles for review, inside jokes/parody shoutouts, or normal discussion with no paid offer or external show CTA.",
              "5. If the Pass-1 range accidentally spans across unrelated episode discussion or an editorial shoutout alongside a genuine sponsor read, return ONLY the genuine advertisement interval(s) and exclude the unrelated conversation or editorial shoutout.",
              `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
          ].join("\n");

    const sponsorContext = isDynamic
        ? undefined
        : formatSponsorsSummaryForRefinement(episodeDescription);
    const hitHint = isPreRoll
        ? `Pre-Roll Ad Block starting at [0:00] (Pass 1 detected "${interval.sponsor ?? "unknown"}"). Inspect EVERY line from #0 up to where the podcast hosts actually welcome listeners to the show—include ALL back-to-back pre-roll commercials and stop strictly BEFORE the hosts' welcome.`
        : `Confirmed Sponsor(s): "${interval.sponsor ?? "unknown"}" (Pass-1 hit ends around ${formatSegmentTimestamp(interval.endSeconds)}; ${interval.reason}). Walk BACKWARD only to the exact abrupt topic-shift sentence where this ad's opening hook, testimonial, or story starts (do NOT pull in prior host discussion), include any immediately back-to-back 2nd sponsor in the same break even if Pass 1 missed its name, and stop each endSegmentId strictly INCLUSIVE of the ad's final CTA/tagline/disclaimer line—NEVER include the first sentence of resumed episode narration or Q&A.`;
    const lines = [
        podcastTitle ? `Show Name: ${podcastTitle}` : null,
        episodeTitle ? `Episode Title: ${episodeTitle}` : null,
        sponsorContext ? `Episode Sponsor Context: ${sponsorContext}` : null,
        hitHint,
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
    const sliceEnd = interval.endSeconds + 45;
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
    maxAttempts: number,
    maxEndSeconds: number = 150
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    const cutoff = Math.min(150, maxEndSeconds);
    const openingSegments = orderedSegments
        .filter((s) => s.start < cutoff && s.end <= cutoff + 2)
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

function buildClosingPostRollPrompt(
    closingWindow: TranscriptWindow,
    podcastTitle?: string,
    episodeTitle?: string,
    repairError?: string,
    jsonOnlyFallback: boolean = false
): { system: string; user: string } {
    const system = [
        "You are checking ONLY the final ~75 seconds of a podcast audio file for dynamically inserted post-roll commercials or external broadcast spots played AFTER the hosts finish the episode.",
        "Podcasters using dynamic ad insertion (DAI) often have 15–60 seconds of unrelated external brand commercials, jingles, or PSAs spliced at the VERY END after the hosts sign off or outro music plays.",
        "Mark ONLY genuine post-roll commercial advertisements, brand jingles, or third-party broadcast spots at the end (`adType=\"dynamic_insertion\"`), starting cleanly AFTER the hosts' final conversation/sign-off and ending at the final ad line.",
        "STRICT EXCLUSIONS — Return an EMPTY `ad_intervals` array [] if the episode ends directly with:",
        "- Normal episode conversation, narration, or host sign-offs ('Thanks for listening', 'See you next week', 'Goodbye') with NO external commercial afterward.",
        `Respond strictly via the ${TOOL_NAME} tool (or valid JSON if tool invocation is disabled).`,
    ].join("\n");

    const lines = [
        podcastTitle ? `Show Name: ${podcastTitle}` : null,
        episodeTitle ? `Episode Title: ${episodeTitle}` : null,
        `Closing Transcript (segments #${closingWindow.startSegmentId}..#${closingWindow.endSegmentId}):`,
        "",
        closingWindow.text,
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

async function detectClosingDynamicPostRoll(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    orderedSegments: TranscriptionSegment[],
    segmentsById: Map<number, TranscriptionSegment>,
    podcastTitle: string | undefined,
    episodeTitle: string | undefined,
    maxAttempts: number
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    if (orderedSegments.length === 0) {
        return { intervals: [], usage: { inputTokens: 0, outputTokens: 0 } };
    }
    const lastEnd = orderedSegments[orderedSegments.length - 1].end;
    const cutoff = Math.max(0, lastEnd - 75);
    const closingSegments = orderedSegments
        .filter((s) => s.end >= cutoff)
        .slice(-35);
    if (closingSegments.length === 0) {
        return { intervals: [], usage: { inputTokens: 0, outputTokens: 0 } };
    }

    const closingWindow: TranscriptWindow = {
        windowIndex: 0,
        startSegmentId: closingSegments[0].id,
        endSegmentId: closingSegments[closingSegments.length - 1].id,
        startSeconds: closingSegments[0].start,
        endSeconds: closingSegments[closingSegments.length - 1].end,
        text: closingSegments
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
                startSegmentId: closingWindow.startSegmentId,
                endSegmentId: closingWindow.endSegmentId,
            },
            segmentsById,
            1024,
            maxAttempts,
            "Closing post-roll detection failed",
            (repairError, jsonOnlyFallback) =>
                buildClosingPostRollPrompt(
                    closingWindow,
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
    const refinementModelId =
        options.refinementModelId ||
        process.env.AD_REFINEMENT_MODEL_ID ||
        DEFAULT_AD_REFINEMENT_MODEL_ID;
    const maxWindowChars = options.maxWindowChars ?? 18_000;
    const overlapSegments = options.overlapSegments ?? 45;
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
            intervalHasCommercialSignal(
                orderedSegments,
                interval,
                options.episodeDescription,
                options.podcastTitle
            )
        ),
        {
            durationSeconds: transcription.durationSeconds,
            minConfidence: options.minConfidence ?? "medium",
            minDurationSeconds: pass1MinDuration,
            mergeGapSeconds: 6.0,
            podcastTitle: options.podcastTitle,
            requireSponsor: true,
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
            const firstPass1Start =
                filteredPass1.length > 0 ? filteredPass1[0].startSeconds : 150;
            const preRoll = await detectOpeningDynamicPreRoll(
                client,
                refinementModelId,
                orderedSegments,
                segmentsById,
                options.podcastTitle,
                options.episodeTitle,
                maxAttemptsPerWindow,
                firstPass1Start
            );
            refinedList.push(
                ...preRoll.intervals.filter(
                    (i) =>
                        i.startSeconds <= 15 &&
                        Boolean(normalizeSponsorName(i.sponsor))
                )
            );
            totalUsage.inputTokens += preRoll.usage.inputTokens;
            totalUsage.outputTokens += preRoll.usage.outputTokens;
        }
        for (const interval of filteredPass1) {
            const refined = await refineSingleIntervalBoundaries(
                client,
                refinementModelId,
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
        const totalEnd =
            orderedSegments.length > 0
                ? orderedSegments[orderedSegments.length - 1].end
                : 0;
        if (
            orderedSegments.length >= 6 &&
            totalEnd >= 180 &&
            !refinedList.some((i) => i.endSeconds >= totalEnd - 45)
        ) {
            const postRoll = await detectClosingDynamicPostRoll(
                client,
                refinementModelId,
                orderedSegments,
                segmentsById,
                options.podcastTitle,
                options.episodeTitle,
                maxAttemptsPerWindow
            );
            refinedList.push(
                ...postRoll.intervals.filter(
                    (i) => Boolean(normalizeSponsorName(i.sponsor))
                )
            );
            totalUsage.inputTokens += postRoll.usage.inputTokens;
            totalUsage.outputTokens += postRoll.usage.outputTokens;
        }
        finalRaw = refinedList.filter((interval) =>
            intervalHasCommercialSignal(
                orderedSegments,
                interval,
                options.episodeDescription,
                options.podcastTitle
            )
        );
    }

    const lastSpokenEndSeconds =
        orderedSegments.length > 0
            ? orderedSegments[orderedSegments.length - 1].end
            : undefined;

    const ad_intervals = normalizeAndMergeAdIntervals(finalRaw, {
        durationSeconds: transcription.durationSeconds,
        minConfidence: options.minConfidence ?? "medium",
        minDurationSeconds,
        mergeGapSeconds: 6.0,
        podcastTitle: options.podcastTitle,
        requireSponsor: true,
        preRollSnapSeconds: options.preRollSnapSeconds ?? 25,
        postRollSnapSeconds: options.postRollSnapSeconds ?? 8,
        lastSpokenEndSeconds,
    });

    return {
        ad_intervals,
        modelId,
        windowsProcessed: windows.length,
        usage: totalUsage,
    };
}
