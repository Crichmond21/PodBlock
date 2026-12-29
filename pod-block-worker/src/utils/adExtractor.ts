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
                "Ordered list of unambiguous commercial advertisements, paid sponsorships, or external podcast cross-promos in this transcript window. Return [] if none appear.",
            items: {
                type: "object",
                properties: {
                    startSegmentId: {
                        type: "integer",
                        description:
                            "Segment #id where the advertisement begins (including its opening hook, teaser question, personal setup, jingle, or break lead-in).",
                    },
                    endSegmentId: {
                        type: "integer",
                        description:
                            "INCLUSIVE segment #id of the LAST line of the advertisement (NEVER the first line of resumed show conversation, narration, or filler); must be >= startSegmentId.",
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
                            "Commercial brand, product, service, or external promoted show. Omit if unclear (never put the podcast's own show name or 'Unknown'/'N/A').",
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
        const isLast = i === mergedParts.length - 1;
        const nextEnd = isLast
            ? seg.end
            : Number((seg.start + (totalDur * consumed) / totalChars).toFixed(3));
        if (nextEnd > cursor) {
            result.push({
                id: seg.id,
                start: Number(cursor.toFixed(3)),
                end: nextEnd,
                text: mergedParts[i],
                ...(isLast && seg.speakerTurnNext ? { speakerTurnNext: true } : {}),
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

function formatTranscriptLines(segments: TranscriptionSegment[]): string[] {
    return segments.map((seg, idx) => {
        const prevTurn = idx > 0 && segments[idx - 1].speakerTurnNext === true;
        const turnPrefix = prevTurn ? "[TURN] " : "";
        return `#${seg.id} [${formatSegmentTimestamp(seg.start)}]: ${turnPrefix}${seg.text.trim()}`;
    });
}

/**
 * Formats transcript segments as `#id [timestamp]: text` (with `[TURN]` prefix on speaker
 * changes when `speakerTurnNext` is provided by tinydiarize) into overlapping windows bounded
 * by character count. Splits multi-sentence Whisper segments so boundaries land cleanly on
 * sentence starts/ends.
 */
export function buildTranscriptWindows(
    transcription: NormalizedTranscription,
    maxWindowChars: number = 12_000,
    overlapSegments: number = 35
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
    for (const seg of segments) {
        segmentsById.set(seg.id, seg);
    }
    const formattedLines = formatTranscriptLines(segments);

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
    separateDynamicFromHost?: boolean;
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
        const isDynamicMismatch =
            opts.separateDynamicFromHost === true &&
            prev !== undefined &&
            (prev.adType === "dynamic_insertion") !==
                (current.adType === "dynamic_insertion");
        if (
            !prev ||
            current.startSeconds > prev.endSeconds + mergeGapSeconds ||
            isDynamicMismatch
        ) {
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

function parseEpisodeDescription(episodeDescription?: string): {
    sponsors?: string;
    chapters?: string;
} {
    if (!episodeDescription) return {};
    const parts = episodeDescription.split(/\bCHAPTERS:\s*/i);
    const sponsors = parts[0]?.trim().slice(0, 1000) || undefined;
    // Strip raw timestamps (00:11:29) so the model never confuses chapter minutes with segment #ids
    const chapters = parts[1]
        ? parts[1].replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "·").trim().slice(0, 800)
        : undefined;
    return { sponsors, chapters };
}

function buildAdPrompt(
    window: TranscriptWindow,
    podcastTitle?: string,
    episodeTitle?: string,
    episodeDescription?: string,
    repairError?: string,
    jsonOnlyFallback: boolean = false,
    refinementHint?: string
): { system: string; user: string } {
    const isZoomedRefinement = Boolean(refinementHint);
    const { sponsors, chapters } = parseEpisodeDescription(episodeDescription);

    // 2 crisp roles instead of 5 specialized prompts:
    //  - Pass 1 (Detection): high-precision scan across overlapping transcript windows.
    //  - Pass 2 (Refinement): boundary-focused prompt that walks backward into opening hooks
    //    and forward through closing URL/CTA repeats (or rejects false positives).
    const system = isZoomedRefinement
        ? [
              "You are refining exact start and end segment boundaries of a podcast ad break (or checking an opening/closing dynamic-ad slot) in this zoomed transcript slice.",
              "Transcript lines are `#id [timestamp]: text` (with `[TURN]` marking speaker changes when available).",
              "Ads VERY OFTEN begin 1–6 lines BEFORE the sponsor/brand name is spoken—with an opening hook, rhetorical question, personal story/anecdote, stranger's first-person testimonial ('I've grown up here...'), jingle, or break lead-in.",
              "Rules:",
              "1. Walk BACKWARD line-by-line before the brand/show name to the exact first sentence where the prior episode topic ends and the ad's opening hook, testimonial, jingle, or setup begins. NEVER start on a mid-ad pivot line like 'That's why I'm hooked on/all in on/love [Brand]', 'That's where [Brand] comes in', or 'It's a podcast where...'—walk backward past the entire problem/anecdote monologue leading into that pivot! Start at `#0` for pre-rolls before the hosts greet listeners.",
              "2. Walk FORWARD through the VERY LAST closing CTA, repeated URL/domain line (e.g. 'mazehq.com slash darknet.', 'Slash [handle].'), spelling, tagline ('Enjoy Coca-Cola.', 'That's Drive with Jim Farley.'), or disclaimer ('Link is in the show notes.', 'Rates may vary.'). `endSegmentId` is INCLUSIVE—stop STRICTLY before resumed show talk, Q&A, narration, welcome greetings, or conversational filler ('Well,', 'Yeah,', 'So,').",
              "3. NEVER drop a back-to-back 2nd or 3rd sponsor read or external commercial! If another distinct sponsor read, external dynamic commercial (classify external broadcast/jingle commercials like Coca-Cola/Hilton/Meta/Kia as `adType=\"dynamic_insertion\"`), or podcast promo touches this ad immediately with ZERO episode talk between them, emit it as a SEPARATE object with its own `sponsor`. NEVER bridge across episode conversation!",
              "4. Return an EMPTY `ad_intervals` array [] if this slice is a FALSE POSITIVE (host welcome/sign-off, listener email outreach asking for tips/questions/cars, inside joke, or guest interview/editorial chapter about a guest's own business with no paid CTA).",
              `Respond strictly via the ${TOOL_NAME} tool (or raw JSON if tool invocation is disabled).`,
          ].join("\n")
        : [
              "You are an expert podcast audio editor detecting commercial advertisements to remove from episode audio.",
              "False positives delete real episode conversation. Many episodes or windows contain ZERO ads—returning an empty `ad_intervals` array [] is normal and expected.",
              "Transcript lines are formatted `#id [timestamp]: text` (with `[TURN]` marking speaker changes when available: rapid `[TURN]` back-and-forth is typically host/guest banter, whereas an uninterrupted stretch after a `[TURN]` is often a solo host read or external commercial).",
              "",
              "WHAT TO DETECT (emit ONE separate item per distinct ad/sponsor, even when 2–3 ads run back-to-back with zero episode talk between them):",
              "1. `dynamic_insertion`: External broadcast commercials, brand jingles (e.g. Coca-Cola, Hilton, auto/retail dealer spots), or PSAs spliced at [0:00] pre-roll, mid-roll, or post-roll—often with NO URL or host intro, and often starting 1–5 lines before the brand is named.",
              "2. `host_read`: Paid sponsor reads or Patreon/membership promos containing a concrete advertiser CTA (spoken URL/domain, promo/discount code, % off, free quote/trial/shipping, link in show notes/description, app download, giveaway, or 'sponsored by' / 'brought to you by' with a real offer).",
              "3. `promo`: External podcast cross-promos or show trailers pitching a DIFFERENT podcast, ending with 'wherever you get your podcasts', 'search for [Show] in your podcast app', or 'subscribe/follow'. Put the promoted show name in `sponsor`.",
              "",
              "STRICT EXCLUSIONS — NEVER mark:",
              "- Show welcomes/intros ('Hello and welcome to...', 'This is [Show Name]'), host sign-offs ('Thanks for listening', 'See you next week'), or the podcast's own show name.",
              "- Listener/editorial outreach where hosts give a show/staff email asking for questions, tips, case suggestions, or vehicles to review.",
              "- Guest introductions, guest interviews, or playful 'brought to you by [Guest's Business]' discussions about an in-studio guest's own business/company/book/project when there is NO paid sponsor CTA.",
              "- Normal conversation, banter, jokes, reviews, or news discussing cars, tech, AI, or brands.",
              "",
              "NEVER bridge across episode talk between two separate ad breaks, and NEVER emit an ad from description metadata unless those exact sponsor words are actually spoken in THIS transcript window.",
              `Respond strictly via the ${TOOL_NAME} tool (or raw JSON if tool invocation is disabled).`,
          ].join("\n");

    const metadataLines = [
        podcastTitle ? `Show Name: ${podcastTitle}` : null,
        episodeTitle ? `Episode Title: ${episodeTitle}` : null,
        sponsors ? `Episode Description / Sponsors: ${sponsors}` : null,
        chapters && !isZoomedRefinement
            ? `Editorial Episode Topics (NOT paid sponsors unless also listed in Sponsors above): ${chapters}`
            : null,
        refinementHint
            ? `${refinementHint}\nZoomed Transcript Slice (segments #${window.startSegmentId}..#${window.endSegmentId}):`
            : `Transcript Window #${window.windowIndex + 1} (segments #${window.startSegmentId}..#${window.endSegmentId}):`,
    ].filter((v): v is string => v !== null);

    const parts = [metadataLines.join("\n"), "", window.text];

    if (repairError) {
        parts.push(
            "",
            jsonOnlyFallback
                ? `IMPORTANT: Respond ONLY with a raw JSON object matching { "ad_intervals": [ { "startSegmentId": number, "endSegmentId": number, "confidence": "high"|"medium"|"low", "adType": "host_read"|"dynamic_insertion"|"promo"|"sponsor_mention"|"unknown", "sponsor"?: string, "reason": string } ] }. Previous error: ${repairError}`
                : `IMPORTANT: Your previous response failed strict schema validation. Fix the output and call ${TOOL_NAME} again:\n${repairError}`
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

const CONVERSATIONAL_FILLER_OPEN =
    /^(?:well|yeah|yep|yes|no|so|okay|ok|um|uh|right|anyway|wait|oh|ah|huh)[,\s]*$/i;

function walkStartToSentenceStart(
    segmentsById: Map<number, TranscriptionSegment>,
    startSeg: TranscriptionSegment,
    windowStartId: number
): TranscriptionSegment {
    let best = startSeg;
    for (let step = 0; step < 4 && best.id > windowStartId; step++) {
        const prev = segmentsById.get(best.id - 1);
        if (!prev) break;
        if (best.start - prev.end > 1.5 || startSeg.start - prev.start > 15) break;

        const currTrimmed = best.text.trim();
        const prevTrimmed = prev.text.trim();
        const currStartsLower = /^[a-z]/.test(currTrimmed);
        const prevEndsOpen =
            prevTrimmed.length > 0 && !/[.!?]["')\]]*$/.test(prevTrimmed);

        if (currStartsLower || prevEndsOpen) {
            best = prev;
        } else {
            break;
        }
    }
    return best;
}

function finishOpenMidSentenceSplit(
    segmentsById: Map<number, TranscriptionSegment>,
    endSeg: TranscriptionSegment,
    windowEndId: number
): TranscriptionSegment {
    let best = endSeg;
    for (let step = 0; step < 2 && best.id < windowEndId; step++) {
        const nextSeg = segmentsById.get(best.id + 1);
        if (!nextSeg) break;
        if (nextSeg.start - best.end > 1.5 || nextSeg.end - nextSeg.start > 10) break;

        const currTrimmed = best.text.trim();
        const nextTrimmed = nextSeg.text.trim();
        const currEndsOpen =
            currTrimmed.length > 0 &&
            !/[.!?]["')\]]*$/.test(currTrimmed) &&
            !CONVERSATIONAL_FILLER_OPEN.test(currTrimmed);
        if (currEndsOpen && /^[a-z]/.test(nextTrimmed)) {
            best = nextSeg;
        } else {
            break;
        }
    }
    return best;
}

function isTransientBedrockError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const code = e.$metadata?.httpStatusCode;
    if (code === 429 || (typeof code === "number" && code >= 500 && code < 600)) {
        return true;
    }
    const name = e.name ?? "";
    return (
        name === "ThrottlingException" ||
        name === "ServiceUnavailableException" ||
        name === "InternalServerException" ||
        name === "ModelTimeoutException" ||
        /throttl|too many requests|service unavailable|timed?\s*out/i.test(e.message ?? "")
    );
}

async function invokeAdExtractionWindow(
    client: Pick<BedrockRuntimeClient, "send">,
    modelId: string,
    window: TranscriptWindow,
    segmentsById: Map<number, TranscriptionSegment>,
    podcastTitle: string | undefined,
    episodeTitle: string | undefined,
    episodeDescription: string | undefined,
    maxAttempts: number,
    refinementHint?: string
): Promise<{ intervals: AdInterval[]; usage: AdExtractionUsage }> {
    const isZoomedRefinement = Boolean(refinementHint);
    let lastError = "";
    let useToolChoice = true;
    const totalUsage: AdExtractionUsage = { inputTokens: 0, outputTokens: 0 };
    const failureContext = isZoomedRefinement
        ? "Boundary refinement failed"
        : `Ad extraction failed schema validation for window ${window.windowIndex}`;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { system, user } = buildAdPrompt(
            window,
            podcastTitle,
            episodeTitle,
            episodeDescription,
            attempt > 1 ? lastError : undefined,
            !useToolChoice,
            refinementHint
        );

        const command = new ConverseCommand({
            modelId,
            system: [{ text: system }],
            messages: [{ role: "user", content: [{ text: user }] }],
            inferenceConfig: {
                temperature: 0,
                maxTokens: isZoomedRefinement ? 2048 : 4096,
            },
            ...(useToolChoice
                ? {
                      toolConfig: {
                          tools: [
                              {
                                  toolSpec: {
                                      name: TOOL_NAME,
                                      description:
                                          "Records detected advertisement intervals using exact segment IDs and verbatim boundary quotes.",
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
            if (attempt < maxAttempts && isTransientBedrockError(err)) {
                const delayMs = Math.min(4000, 500 * Math.pow(2, attempt - 1));
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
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
                item.startSegmentId < window.startSegmentId ||
                item.endSegmentId > window.endSegmentId
            ) {
                skippedOutOfRange.push(
                    `#${item.startSegmentId}..#${item.endSegmentId}`
                );
                continue;
            }

            const rawStartSeg = segmentsById.get(item.startSegmentId);
            const rawEndSeg = segmentsById.get(item.endSegmentId);
            if (!rawStartSeg || !rawEndSeg) {
                skippedOutOfRange.push(
                    `#${!rawStartSeg ? item.startSegmentId : item.endSegmentId}`
                );
                continue;
            }

            const startSeg = walkStartToSentenceStart(
                segmentsById,
                rawStartSeg,
                window.startSegmentId
            );
            const endSeg = finishOpenMidSentenceSplit(
                segmentsById,
                rawEndSeg,
                window.endSegmentId
            );
            if (endSeg.end <= startSeg.start) {
                continue;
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

        if (skippedOutOfRange.length > 0) {
            if (attempt < maxAttempts) {
                lastError = `Segment range ${skippedOutOfRange.join(", ")} is outside window bounds [#${window.startSegmentId}..#${window.endSegmentId}]. Every ID MUST be strictly inside [#${window.startSegmentId}..#${window.endSegmentId}]; omit or fix out-of-range items.`;
                continue;
            }
            console.warn(
                `${failureContext}: dropping out-of-bounds segment item(s) ${skippedOutOfRange.join(", ")} on final attempt (keeping ${resolved.length} valid interval(s) in [#${window.startSegmentId}..#${window.endSegmentId}]).`
            );
        }

        return { intervals: resolved, usage: totalUsage };
    }

    throw new Error(
        `${failureContext} after ${maxAttempts} attempts: ${lastError}`
    );
}

const HARD_COMMERCIAL_CTA_SIGNAL =
    /\b(?:dot\s+(?:com|org|net|io|co)|promo(?:\s*code)?|discount(?:\s*code)?|coupon|free (?:quote|trial|inspection|shipping)|no late fees|link(?:'?s)?\s+(?:is |are )?in (?:the )?(?:description|show notes|bio)|check (?:the )?(?:show notes|description)|enter to win|giveaway|patreon|subscribe (?:today|now|to (?:it|the podcast))|wherever you (?:get|listen to)(?: your)? podcasts?|(?:in|on|and) your podcast app|apple podcasts|on spotify|visit your local .{1,40}dealer|see (?:retailer|dealer) for .{0,25}details|download the .{1,30}app|try (?:it|.{1,35}) (?:for free|today)|learn more at|call (?:1[- ]?)?(?:800|888|877|866|855|844|833))\b|\b(?:search for|follow|listen to)\b[^.!?]{0,80}\bpodcast\b|\b[a-z0-9-]+\.(?:com|org|net|io|co|fm|ai|skin|app)\b|\b\d{1,2}\s*%\s*off\b|\$\d+\s*off\b/i;

const SOFT_SPONSOR_PHRASE_SIGNAL =
    /\b(?:brought to you by|sponsored by|our sponsor|supporting the sponsors|this episode'?s sponsors|support (?:of the show |for (?:this|today'?s) (?:episode|show) )?(?:is )?(?:coming in|comes from))\b/i;

const MAX_SOFT_ONLY_SPONSOR_DURATION_SECONDS = 35;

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
    const { sponsors: sponsorSection } = parseEpisodeDescription(episodeDescription);
    if (!sponsorSection) return false;

    const hasDescCommercialContext =
        /\b(?:sponsors?|#ad|promo|discount|https?:\/\/|[a-z0-9-]+\.(?:com|org|net|io|co|ai|to)\/)\b/i.test(
            sponsorSection
        );
    if (!hasDescCommercialContext) return false;

    const descLower = sponsorSection.toLowerCase();
    const textLower = intervalText.toLowerCase();
    const showLower = podcastTitle?.trim().toLowerCase() ?? "";

    const candidates = sponsor
        .split(/[,;&/]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 5 && s !== showLower);

    return candidates.some((cand) => {
        if (descLower.includes(cand) && textLower.includes(cand)) {
            return true;
        }
        const tokens = cand
            .split(/\s+/)
            .filter(
                (t) =>
                    t.length >= 4 &&
                    !/^(?:with|from|this|that|your|show|podcast)$/.test(t)
            );
        return (
            tokens.length >= 2 &&
            tokens.every((t) => descLower.includes(t) && textLower.includes(t))
        );
    });
}

function sponsorMatchesEditorialChapter(
    sponsor: string | undefined,
    episodeDescription: string | undefined
): boolean {
    if (!sponsor || !episodeDescription) return false;
    const { sponsors: sponsorSection, chapters } =
        parseEpisodeDescription(episodeDescription);
    if (!chapters) return false;

    const chaptersNorm = chapters.toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const sponsorSectionNorm = (sponsorSection ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ");

    const candidates = sponsor
        .split(/[,;&/]+/)
        .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim())
        .filter((s) => s.length >= 4);

    return candidates.some((cand) => {
        if (sponsorSectionNorm.includes(cand)) {
            return false;
        }
        if (chaptersNorm.includes(cand)) {
            return true;
        }
        const tokens = cand
            .split(/\s+/)
            .filter(
                (t) =>
                    t.length >= 4 &&
                    !/^(?:with|from|this|that|your|show|podcast|store|storage|company)$/.test(
                        t
                    )
            );
        if (tokens.length < 2) return false;
        if (tokens.every((t) => sponsorSectionNorm.includes(t))) return false;
        return tokens.every((t) => chaptersNorm.includes(t));
    });
}

function intervalHasCommercialSignal(
    segments: TranscriptionSegment[],
    interval: AdInterval,
    episodeDescription?: string,
    podcastTitle?: string
): boolean {
    const rawText = segments
        .filter(
            (s) => s.end > interval.startSeconds && s.start < interval.endSeconds
        )
        .map((s) => s.text)
        .join(" ");
    const text = LISTENER_OUTREACH_CONTEXT.test(rawText)
        ? rawText.replace(EMAIL_OUTREACH_PHRASE, " ")
        : rawText;

    if (HARD_COMMERCIAL_CTA_SIGNAL.test(text)) {
        return true;
    }
    if (
        sponsorConfirmedInDescription(
            interval.sponsor,
            text,
            episodeDescription,
            podcastTitle
        )
    ) {
        return true;
    }
    if (interval.adType === "dynamic_insertion") {
        return !sponsorMatchesEditorialChapter(
            interval.sponsor,
            episodeDescription
        );
    }
    const durationSeconds = interval.endSeconds - interval.startSeconds;
    return (
        durationSeconds <= MAX_SOFT_ONLY_SPONSOR_DURATION_SECONDS &&
        SOFT_SPONSOR_PHRASE_SIGNAL.test(text) &&
        !sponsorMatchesEditorialChapter(interval.sponsor, episodeDescription)
    );
}

/**
 * Extracts and validates advertisement intervals from a normalized episode transcription
 * using a unified quote-anchored Bedrock Converse pipeline (coarse window pass + optional
 * zoomed pod refinement using the same prompt and model).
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
    const maxWindowChars = options.maxWindowChars ?? 12_000;
    const overlapSegments = options.overlapSegments ?? 35;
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
        const result = await invokeAdExtractionWindow(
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
    const pass1MinDuration = refineBoundaries
        ? Math.min(5.0, minDurationSeconds)
        : minDurationSeconds;

    const coarsePods = normalizeAndMergeAdIntervals(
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
            separateDynamicFromHost: refineBoundaries,
        }
    );

    let finalRaw = coarsePods;
    if (refineBoundaries) {
        const refinedList: AdInterval[] = [];

        // Focused opening check (reusing the same refinement prompt) when Pass 1 didn't flag
        // a [0:00] pre-roll, catching DAI jingles masked by static 00:00 RSS chapters.
        if (
            !coarsePods.some((i) => i.startSeconds <= 5) &&
            orderedSegments.length > 0 &&
            orderedSegments[0].start < 45
        ) {
            const firstPodStart =
                coarsePods.length > 0 ? coarsePods[0].startSeconds : 150;
            const cutoff = Math.min(150, firstPodStart);
            const openingSegments = orderedSegments
                .filter((s) => s.start < cutoff && s.end <= cutoff + 2)
                .slice(0, 50);
            if (openingSegments.length > 0) {
                const openingWindow: TranscriptWindow = {
                    windowIndex: 0,
                    startSegmentId: openingSegments[0].id,
                    endSegmentId: openingSegments[openingSegments.length - 1].id,
                    startSeconds: openingSegments[0].start,
                    endSeconds: openingSegments[openingSegments.length - 1].end,
                    text: formatTranscriptLines(openingSegments).join("\n"),
                };
                try {
                    const preRoll = await invokeAdExtractionWindow(
                        client,
                        refinementModelId,
                        openingWindow,
                        segmentsById,
                        options.podcastTitle,
                        options.episodeTitle,
                        undefined, // omit static 00:00 chapters on opening pre-roll check
                        maxAttemptsPerWindow,
                        "Opening Pre-Roll Check: inspect ONLY the opening lines starting at #0 BEFORE the hosts greet listeners ('Hello and welcome...', 'This is [Show Name]'). Emit any dynamically inserted external brand commercial/jingle/PSA starting at #0; return [] if the episode begins directly with the hosts or narration."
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
                } catch {
                    // Best-effort pre-roll check
                }
            }
        }

        for (let idx = 0; idx < coarsePods.length; idx++) {
            const pod = coarsePods[idx];
            const prev = idx > 0 ? coarsePods[idx - 1] : undefined;
            const next = idx + 1 < coarsePods.length ? coarsePods[idx + 1] : undefined;

            // Clamp zoomed slice against adjacent pods so separate ad breaks can never bridge
            const minStart = prev
                ? Math.min(pod.startSeconds - 5, prev.endSeconds + 2)
                : 0;
            const maxEnd = next
                ? Math.max(pod.endSeconds + 5, next.startSeconds - 2)
                : Number.POSITIVE_INFINITY;

            const sliceStart = Math.max(0, minStart, pod.startSeconds - 60);
            const sliceEnd = Math.min(maxEnd, pod.endSeconds + 90);
            const windowSegments = orderedSegments.filter(
                (s) => s.end >= sliceStart && s.start <= sliceEnd
            );

            if (windowSegments.length === 0) {
                refinedList.push(pod);
                continue;
            }

            const zoomWindow: TranscriptWindow = {
                windowIndex: idx,
                startSegmentId: windowSegments[0].id,
                endSegmentId: windowSegments[windowSegments.length - 1].id,
                startSeconds: windowSegments[0].start,
                endSeconds: windowSegments[windowSegments.length - 1].end,
                text: formatTranscriptLines(windowSegments).join("\n"),
            };

            const podHint =
                pod.startSeconds <= 5
                    ? `Pre-Roll Refinement (Pass 1 detected "${pod.sponsor ?? "unknown"}" at [0:00]): inspect every line from #0 up to where the podcast hosts greet listeners; include all back-to-back pre-roll ads (set adType="dynamic_insertion" for external broadcast commercials) and stop strictly before the hosts' welcome.`
                    : pod.adType === "dynamic_insertion"
                      ? `External Dynamic Commercial Refinement (adType="dynamic_insertion", Pass 1 detected "${pod.sponsor ?? "unknown"}" ending around ${formatSegmentTimestamp(pod.endSeconds)}): keep adType="dynamic_insertion", walk backward to the commercial's opening jingle/teaser/testimonial, include any immediately touching commercial/sponsor, and stop strictly on the commercial's closing tagline/CTA before resumed host talk or filler ('Well,', 'Yeah,').`
                      : `Ad Break Boundary Refinement (Confirmed Sponsor(s): "${pod.sponsor ?? "unknown"}", Pass-1 hit ends around ${formatSegmentTimestamp(pod.endSeconds)}): walk BACKWARD past any opening hook, rhetorical question, personal story, or problem anecdote leading into pivot lines like "That's why I'm hooked on/all in on..." or "It's a podcast where..." until you reach the exact line where the prior show topic ended; include any back-to-back sponsor/commercial in this break; and stop endSegmentId strictly on the final CTA/URL/tagline/disclaimer (or return [] if this is a false positive).`;

            try {
                const refined = await invokeAdExtractionWindow(
                    client,
                    refinementModelId,
                    zoomWindow,
                    segmentsById,
                    options.podcastTitle,
                    options.episodeTitle,
                    options.episodeDescription,
                    maxAttemptsPerWindow,
                    podHint
                );
                refinedList.push(...refined.intervals);
                totalUsage.inputTokens += refined.usage.inputTokens;
                totalUsage.outputTokens += refined.usage.outputTokens;
            } catch {
                refinedList.push(pod);
            }
        }

        // Focused closing check using the same unified prompt when no ad landed near EOF,
        // catching post-roll DAI commercials spliced after host sign-offs / outro music.
        const totalEnd =
            orderedSegments.length > 0
                ? orderedSegments[orderedSegments.length - 1].end
                : 0;
        if (
            orderedSegments.length >= 6 &&
            totalEnd >= 180 &&
            !refinedList.some((i) => i.endSeconds >= totalEnd - 45)
        ) {
            const closingSegments = orderedSegments
                .filter((s) => s.end >= Math.max(0, totalEnd - 65))
                .slice(-30);
            if (closingSegments.length > 0) {
                const closingWindow: TranscriptWindow = {
                    windowIndex: coarsePods.length,
                    startSegmentId: closingSegments[0].id,
                    endSegmentId: closingSegments[closingSegments.length - 1].id,
                    startSeconds: closingSegments[0].start,
                    endSeconds: closingSegments[closingSegments.length - 1].end,
                    text: formatTranscriptLines(closingSegments).join("\n"),
                };
                try {
                    const postRoll = await invokeAdExtractionWindow(
                        client,
                        refinementModelId,
                        closingWindow,
                        segmentsById,
                        options.podcastTitle,
                        options.episodeTitle,
                        options.episodeDescription,
                        maxAttemptsPerWindow,
                        "Closing Post-Roll Check: inspect ONLY the final ~65s for any dynamically inserted external brand commercial or jingle played AFTER the hosts' final sign-off or outro music ('♪♪'). Return [] if the episode ends directly with normal host conversation or sign-off."
                    );
                    refinedList.push(
                        ...postRoll.intervals.filter(
                            (i) =>
                                i.adType === "dynamic_insertion" &&
                                Boolean(normalizeSponsorName(i.sponsor))
                        )
                    );
                    totalUsage.inputTokens += postRoll.usage.inputTokens;
                    totalUsage.outputTokens += postRoll.usage.outputTokens;
                } catch {
                    // Best-effort post-roll check
                }
            }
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
