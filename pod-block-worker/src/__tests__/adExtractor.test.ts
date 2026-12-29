import {
    buildTranscriptWindows,
    extractAdIntervals,
    normalizeAndMergeAdIntervals,
} from "../utils/adExtractor";
import { NormalizedTranscription } from "../utils/audioChunker";

describe("adExtractor", () => {
    const sampleTranscription: NormalizedTranscription = {
        text: "Intro hello. Sponsored by Acme VPN. Use code POD at acme.com. Back to show.",
        durationSeconds: 120,
        segments: [
            { id: 0, start: 0, end: 10, text: "Intro hello." },
            { id: 1, start: 10, end: 40, text: "Sponsored by Acme VPN." },
            { id: 2, start: 40, end: 80, text: "Use code POD at acme.com." },
            { id: 3, start: 80, end: 120, text: "Back to show." },
        ],
    };

    it("builds overlapping windows with segment bounds when transcript exceeds maxWindowChars", () => {
        const { windows, segmentsById } = buildTranscriptWindows(sampleTranscription, 45, 1);
        expect(windows.length).toBeGreaterThan(1);
        expect(windows[0].startSegmentId).toBe(0);
        expect(windows[windows.length - 1].endSegmentId).toBe(3);
        expect(segmentsById.size).toBe(4);
    });

    it("throws if transcription has no timestamped segments", () => {
        expect(() =>
            buildTranscriptWindows({ text: "empty", segments: [] })
        ).toThrow(/no timestamped segments/);
    });

    it("clamps, sorts, filters tiny fragments, and merges adjacent ad intervals", () => {
        const merged = normalizeAndMergeAdIntervals(
            [
                {
                    startSeconds: 41.5,
                    endSeconds: 78,
                    confidence: "high",
                    adType: "host_read",
                    sponsor: "Acme VPN",
                    reason: "Promo code CTA",
                },
                {
                    startSeconds: 10,
                    endSeconds: 40,
                    confidence: "medium",
                    adType: "host_read",
                    sponsor: "Acme VPN",
                    reason: "Sponsor intro",
                },
                {
                    startSeconds: 95,
                    endSeconds: 95.4,
                    confidence: "low",
                    adType: "unknown",
                    reason: "Too short",
                },
                {
                    startSeconds: 110,
                    endSeconds: 135,
                    confidence: "high",
                    adType: "dynamic_insertion",
                    reason: "Post-roll ad",
                },
            ],
            120,
            2.0,
            1.0
        );

        expect(merged).toHaveLength(2);
        expect(merged[0]).toEqual({
            startSeconds: 10,
            endSeconds: 78,
            confidence: "high",
            adType: "host_read",
            sponsor: "Acme VPN",
            reason: "Sponsor intro; Promo code CTA",
        });
        expect(merged[1]).toEqual({
            startSeconds: 110,
            endSeconds: 120,
            confidence: "high",
            adType: "dynamic_insertion",
            sponsor: undefined,
            reason: "Post-roll ad",
        });
    });

    it("resolves Bedrock segment IDs into exact transcript timestamps", async () => {
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 500, outputTokens: 80 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-1",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Acme VPN",
                                                reason: "Sponsored read with promo code",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(sampleTranscription, {
            modelId: "google.gemma-3-27b-it",
            preRollSnapSeconds: 0,
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(mockClient.send).toHaveBeenCalledTimes(1);
        expect(result.modelId).toBe("google.gemma-3-27b-it");
        expect(result.usage).toEqual({ inputTokens: 500, outputTokens: 80 });
        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 10,
                endSeconds: 80,
                confidence: "high",
                adType: "host_read",
                sponsor: "Acme VPN",
                reason: "Sponsored read with promo code",
            },
        ]);
    });

    it("defaults reason if model omits it while keeping valid segment IDs", async () => {
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 300, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-noreason",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Acme VPN",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(sampleTranscription, {
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(result.modelId).toBe("us.amazon.nova-2-lite-v1:0");
        expect(result.ad_intervals[0].reason).toBe("Detected advertisement segment");
    });

    it("retries with repair prompt when model returns invalid or out-of-window segment IDs", async () => {
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 400, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "tu-bad",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 2,
                                                    endSegmentId: 1, // invalid: end < start
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    reason: "Bad interval",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 450, outputTokens: 60 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "tu-good",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Acme VPN",
                                                    reason: "Corrected interval",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(sampleTranscription, {
            modelId: "google.gemma-3-27b-it",
            preRollSnapSeconds: 0,
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(mockClient.send).toHaveBeenCalledTimes(2);
        expect(result.usage).toEqual({ inputTokens: 850, outputTokens: 100 });
        expect(result.ad_intervals[0].startSeconds).toBe(10);
        expect(result.ad_intervals[0].endSeconds).toBe(80);
    });

    it("throws after exhausting repair attempts", async () => {
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "end_turn",
                usage: { inputTokens: 100, outputTokens: 20 },
                output: {
                    message: {
                        role: "assistant",
                        content: [{ text: "I could not call the tool." }],
                    },
                },
            }),
        };

        await expect(
            extractAdIntervals(sampleTranscription, {
                maxAttemptsPerWindow: 2,
                client: mockClient as any,
            })
        ).rejects.toThrow(/failed schema validation/);
        expect(mockClient.send).toHaveBeenCalledTimes(2);
    });

    it("filters out low-confidence guesses, placeholder sponsors, and show-name self-mentions", async () => {
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 400, outputTokens: 90 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-filter",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 0,
                                                confidence: "medium",
                                                adType: "sponsor_mention",
                                                sponsor: "Words and Numbers",
                                                reason: "Show name intro",
                                            },
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 1,
                                                confidence: "low",
                                                adType: "host_read",
                                                sponsor: "Guess",
                                                reason: "Low confidence guess",
                                            },
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "N/A",
                                                reason: "Implied sponsorless conversation",
                                            },
                                            {
                                                startSegmentId: 2,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Acme VPN",
                                                reason: "Explicit commercial CTA",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(sampleTranscription, {
            podcastTitle: "Words and Numbers",
            episodeTitle: "Episode 537: Unionize This",
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 40,
                endSeconds: 80,
                confidence: "high",
                adType: "host_read",
                sponsor: "Acme VPN",
                reason: "Explicit commercial CTA",
            },
        ]);
    });

    it("falls back to JSON text mode when Bedrock throws ModelErrorException on ToolUse", async () => {
        const modelErr = Object.assign(
            new Error("Model produced invalid sequence as part of ToolUse."),
            { name: "ModelErrorException" }
        );
        const mockClient = {
            send: jest
                .fn()
                .mockRejectedValueOnce(modelErr)
                .mockResolvedValueOnce({
                    stopReason: "end_turn",
                    usage: { inputTokens: 350, outputTokens: 50 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    text: JSON.stringify({
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Acme VPN",
                                                reason: "Recovered via JSON fallback",
                                            },
                                        ],
                                    }),
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(sampleTranscription, {
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(mockClient.send).toHaveBeenCalledTimes(2);
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].sponsor).toBe("Acme VPN");
    });

    it("splits multi-sentence segments and snaps start backward to break lead-in", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 120,
            text: "Every bit here and there. Folks taking a break today because support is coming in from Ethos. Look I am 45. Get a quote at ethos.com.",
            segments: [
                {
                    id: 0,
                    start: 10,
                    end: 16,
                    text: "Every bit here and there. Folks taking a",
                },
                {
                    id: 1,
                    start: 16,
                    end: 24,
                    text: "break today because support is coming in from Ethos.",
                },
                {
                    id: 2,
                    start: 24,
                    end: 50,
                    text: "Look I am 45. Get a quote at ethos.com.",
                },
            ],
        };

        const { windows } = buildTranscriptWindows(trans);
        // Sentence split separates "Every bit here and there." from "Folks taking a"
        expect(windows[0].text).toContain("#0 [0:10]: Every bit here and there.");
        expect(windows[0].text).toContain("#1 [0:");

        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 200, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-snap",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 3, // picked pitch body instead of lead-in #1/#2
                                                endSegmentId: 4,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Ethos",
                                                reason: "Ethos ad",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(trans, {
            preRollSnapSeconds: 0,
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(24);
        expect(result.ad_intervals[0].endSeconds).toBe(50);
    });

    it("drops tiny (<8s) stray ad hallucinations by default in extractAdIntervals", () => {
        const shortTrans: NormalizedTranscription = {
            durationSeconds: 100,
            text: "Hello E55 swap",
            segments: [
                { id: 0, start: 0, end: 5, text: "Hello E55 swap" },
                { id: 1, start: 10, end: 35, text: "Sponsored by Acme. Visit acme.com." },
            ],
        };
        const merged = normalizeAndMergeAdIntervals(
            [
                {
                    startSeconds: 0,
                    endSeconds: 4.8,
                    confidence: "high",
                    adType: "host_read",
                    sponsor: "Ethos",
                    reason: "Stray snippet",
                },
                {
                    startSeconds: 10,
                    endSeconds: 35,
                    confidence: "high",
                    adType: "host_read",
                    sponsor: "Acme",
                    reason: "Real commercial read",
                },
            ],
            { durationSeconds: shortTrans.durationSeconds, minDurationSeconds: 10.0 }
        );
        expect(merged).toHaveLength(1);
        expect(merged[0].sponsor).toBe("Acme");
    });

    it("drops non-dynamic intervals lacking any commercial CTA/sponsorship signal in transcript", async () => {
        const carChat: NormalizedTranscription = {
            durationSeconds: 100,
            text: "The 911 is great and costs 120k with analog gauges. Visit ethos.com/tire for a free quote.",
            segments: [
                {
                    id: 0,
                    start: 0,
                    end: 30,
                    text: "The 911 is great and costs 120k with analog gauges.",
                },
                {
                    id: 1,
                    start: 40,
                    end: 70,
                    text: "Visit ethos.com/tire for a free quote today.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 200, outputTokens: 50 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-sig",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 0,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Porsche 911",
                                                reason: "Car praise",
                                            },
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 1,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Ethos",
                                                reason: "Ethos CTA",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(carChat, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].sponsor).toBe("Ethos");
    });

    it("snaps early pre-roll ads within 25s back to 0s consistently", async () => {
        const preRollTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "What up everybody? It is the show. Brought to you by Off The Record. Visit offtherecord.com/tst for 10% off.",
            segments: [
                { id: 0, start: 0, end: 17.92, text: "What up everybody? It is the show." },
                {
                    id: 1,
                    start: 17.92,
                    end: 68.17,
                    text: "Brought to you by Off The Record. Visit offtherecord.com/tst for 10% off.",
                },
                { id: 2, start: 68.17, end: 300, text: "All right folks, on this episode..." },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 150, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-preroll",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2, // note: split will put ad at #1..#2
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Off The Record",
                                                reason: "Pre-roll ad",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(preRollTrans, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(0);
    });

    it("refines coarse Pass-1 intervals backward into story hooks in Pass 2", async () => {
        const storyTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Great V8 sound on that car. Everybody has someone hard to shop for. Get Aura Frames at auraframes.com with code POD. Next topic.",
            segments: [
                { id: 0, start: 60, end: 80, text: "Great V8 sound on that car." },
                { id: 1, start: 80, end: 100, text: "Everybody has someone hard to shop for." },
                { id: 2, start: 100, end: 130, text: "Get Aura Frames at auraframes.com with code POD." },
                { id: 3, start: 130, end: 160, text: "Next topic." },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 200, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 2,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Aura Frames",
                                                    reason: "Aura CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Aura Frames",
                                                    reason: "Story hook + Aura CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(storyTrans, {
            client: mockClient as any,
        });
        expect(mockClient.send).toHaveBeenCalledTimes(2);
        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 80,
                endSeconds: 130,
                confidence: "high",
                adType: "host_read",
                sponsor: "Aura Frames",
                reason: "Story hook + Aura CTA",
            },
        ]);
    });

    it("detects missed 0:00 DAI commercials via zoomed opening pre-roll scan", async () => {
        const daiTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Finish your essay a day early, enjoy Coca-Cola! Welcome to the car news today.",
            segments: [
                { id: 0, start: 0, end: 15, text: "Finish your essay a day early." },
                { id: 1, start: 15, end: 27, text: "Enjoy Coca-Cola!" },
                { id: 2, start: 30, end: 90, text: "Welcome to the car news today." },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 300, outputTokens: 20 },
                    output: {
                        message: { role: "assistant", content: [{ toolUse: { toolUseId: "p1", name: "record_ad_intervals", input: { ad_intervals: [] } } }] },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 35 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "preroll",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "External Coca-Cola pre-roll jingle",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(daiTrans, {
            episodeDescription: "CHAPTERS: 00:00:00 Show Intro",
            client: mockClient as any,
        });
        expect(mockClient.send).toHaveBeenCalledTimes(2);
        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 0,
                endSeconds: 27,
                confidence: "high",
                adType: "dynamic_insertion",
                sponsor: "Coca-Cola",
                reason: "External Coca-Cola pre-roll jingle",
            },
        ]);
    });

    it("refines Pass-1 0:00 dynamic_insertion pre-rolls with the strict pre-roll dynamic trimmer (not host refinement)", async () => {
        const dynTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Enjoy Coca-Cola! Grab a box of Mike and Ike! Welcome to the show.",
            segments: [
                { id: 0, start: 0, end: 27, text: "Enjoy Coca-Cola!" },
                { id: 1, start: 30, end: 59, text: "Grab a box of Mike and Ike!" },
                { id: 2, start: 60, end: 120, text: "Welcome to the show." },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 200, outputTokens: 30 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-dyn",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 0,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Coca-Cola pre-roll DAI",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 140, outputTokens: 50 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-dyn",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 0,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Coca-Cola pre-roll DAI",
                                                },
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Mike and Ike",
                                                    reason: "Stacked Mike and Ike pre-roll DAI",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(dynTrans, {
            client: mockClient as any,
        });
        expect(mockClient.send).toHaveBeenCalledTimes(2);
        const pass2User = mockClient.send.mock.calls[1][0].input.messages[0].content
            .map((c: any) => c.text)
            .join("\n");
        expect(pass2User).toMatch(/Pre-Roll Refinement.*\[0:00\]/i);
        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 0,
                endSeconds: 59,
                confidence: "high",
                adType: "dynamic_insertion",
                sponsor: "Coca-Cola, Mike and Ike",
                reason: "Coca-Cola pre-roll DAI; Stacked Mike and Ike pre-roll DAI",
            },
        ]);
    });

    it("drops persistently out-of-bounds hallucinated IDs on the final attempt while preserving valid intervals", async () => {
        const mockClient = {
            send: jest.fn().mockResolvedValue({
                stopReason: "tool_use",
                usage: { inputTokens: 250, outputTokens: 50 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "tu-oob",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Acme VPN",
                                                reason: "Valid sponsor read",
                                            },
                                            {
                                                startSegmentId: 1044,
                                                endSegmentId: 1044,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Ghost",
                                                reason: "Hallucinated ID",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const result = await extractAdIntervals(sampleTranscription, {
                maxAttemptsPerWindow: 2,
                refineBoundaries: false,
                preRollSnapSeconds: 0,
                client: mockClient as any,
            });
            expect(mockClient.send).toHaveBeenCalledTimes(2);
            expect(result.ad_intervals).toEqual([
                {
                    startSeconds: 10,
                    endSeconds: 80,
                    confidence: "high",
                    adType: "host_read",
                    sponsor: "Acme VPN",
                    reason: "Valid sponsor read",
                },
            ]);
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining("#1044..#1044")
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("instructs Pass 2 to include thematic contrast setups preceding sponsor reads", async () => {
        const contrastTrans: NormalizedTranscription = {
            durationSeconds: 1200,
            text: "Anyway, that is wild. We talk a lot about cars. But it hit me, protect your family with ethos.com/cars.",
            segments: [
                { id: 0, start: 928, end: 929.9, text: "Anyway, that is wild." },
                { id: 1, start: 929.92, end: 941, text: "We talk a lot on the show about protecting our cars." },
                { id: 2, start: 941, end: 982.6, text: "The thing I really need to look after is my family at ethos.com/cars." },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 150, outputTokens: 30 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-c",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 2,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Ethos",
                                                    reason: "Ethos CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 35 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-c",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Ethos",
                                                    reason: "Thematic contrast setup + Ethos CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(contrastTrans, {
            client: mockClient as any,
        });

        // Assert Pass 2 system prompt explicitly asks to walk backward past opening hooks/anecdotes
        const pass2Cmd = mockClient.send.mock.calls[1][0];
        const pass2System = pass2Cmd.input.system.map((s: any) => s.text).join("\n");
        expect(pass2System).toMatch(/Walk BACKWARD.*opening hook/i);
        expect(result.ad_intervals[0].startSeconds).toBe(929.92);
        expect(result.ad_intervals[0].endSeconds).toBe(982.6);
    });

    it("enforces 16s minimum duration post-Pass-2 while keeping Pass-1 expansion and merged back-to-back DAI spots", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Intro. Cola part 1. Enjoy Cola. Feeding America holiday. Host show. Questions by Sean at site.com. End.",
            segments: [
                { id: 0, start: 0, end: 20, text: "Enjoy Coca-Cola!" },
                { id: 1, start: 22, end: 34, text: "Donate at FeedingAmerica.org/holiday." },
                { id: 2, start: 35, end: 150, text: "Main show talk." },
                { id: 3, start: 150, end: 161, text: "Questions brought to you by Sean at carsandbids.com." },
                { id: 4, start: 161, end: 300, text: "More Q and A." },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 200, outputTokens: 50 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-mix",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 0,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "DAI 1",
                                                },
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Feeding America",
                                                    reason: "DAI 2",
                                                },
                                                {
                                                    startSegmentId: 3,
                                                    endSegmentId: 3,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Sean",
                                                    reason: "11s Q&A joke",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 100, outputTokens: 20 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-sean",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 3,
                                                    endSegmentId: 3,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Sean",
                                                    reason: "11s Q&A joke",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(trans, {
            client: mockClient as any,
        });

        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 0,
                endSeconds: 34,
                confidence: "high",
                adType: "dynamic_insertion",
                sponsor: "Coca-Cola, Feeding America",
                reason: "DAI 1; DAI 2",
            },
        ]);
    });

    it("trims preceding host sign-offs from post-roll dynamic_insertion intervals in Pass 2", async () => {
        const postRollTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Goodbye everyone. Finish your essay a day early. Enjoy Coca-Cola!",
            segments: [
                { id: 0, start: 200, end: 230, text: "Goodbye everyone, bye-bye." },
                { id: 1, start: 230, end: 255, text: "Finish your essay a day early." },
                { id: 2, start: 255, end: 276, text: "Enjoy Coca-Cola!" },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 150, outputTokens: 30 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-post",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Post-roll DAI too wide",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 30 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-post",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 1,
                                                    endSegmentId: 2,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Trimmed host goodbye; Coca-Cola commercial only",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(postRollTrans, {
            client: mockClient as any,
        });
        expect(mockClient.send).toHaveBeenCalledTimes(2);
        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 230,
                endSeconds: 276,
                confidence: "high",
                adType: "dynamic_insertion",
                sponsor: "Coca-Cola",
                reason: "Trimmed host goodbye; Coca-Cola commercial only",
            },
        ]);
    });

    it("filters out staff email outreach mentions lacking commercial offers", async () => {
        const outreachTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Sean at carsandbids.com send us a note. Get your free quote at ethos.com/cars today.",
            segments: [
                {
                    id: 0,
                    start: 30,
                    end: 65,
                    text: "If you get one, Sean at carsandbids.com, send us a note, we will review your pickup truck.",
                },
                {
                    id: 1,
                    start: 100,
                    end: 150,
                    text: "Get your free quote at ethos.com/cars today.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 150, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-outreach",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 0,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "carsandbids.com",
                                                reason: "Staff email outreach",
                                            },
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 1,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Ethos",
                                                reason: "Ethos quote CTA",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(outreachTrans, {
            refineBoundaries: false,
            client: mockClient as any,
        });

        expect(result.ad_intervals).toEqual([
            {
                startSeconds: 100,
                endSeconds: 150,
                confidence: "high",
                adType: "host_read",
                sponsor: "Ethos",
                reason: "Ethos quote CTA",
            },
        ]);
    });

    it("keeps podcast cross-promos with podcast-app or 'wherever you get your podcasts' CTAs", async () => {
        const promoTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Car talk. Search for Drive with Jim Farley and your podcast app. Follow Best of Luck wherever you get your podcasts.",
            segments: [
                { id: 0, start: 0, end: 40, text: "Normal show conversation." },
                {
                    id: 1,
                    start: 50,
                    end: 95,
                    text: "Listen to Drive with Jim Farley, search for Drive with Jim Farley and your podcast app.",
                },
                {
                    id: 2,
                    start: 120,
                    end: 165,
                    text: "Follow Best of Luck with Kyla Scanlon wherever you get your podcasts.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 150, outputTokens: 60 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-promos",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 1,
                                                endSegmentId: 1,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Drive with Jim Farley",
                                                reason: "Podcast app search CTA",
                                            },
                                            {
                                                startSegmentId: 2,
                                                endSegmentId: 2,
                                                confidence: "high",
                                                adType: "promo",
                                                sponsor: "Best of Luck with Kyla Scanlon",
                                                reason: "External podcast promo",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(promoTrans, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(2);
        expect(result.ad_intervals.map((i) => i.sponsor)).toEqual([
            "Drive with Jim Farley",
            "Best of Luck with Kyla Scanlon",
        ]);
    });

    it("walks startSegmentId back across mid-sentence Whisper splits without crossing sentence boundaries", async () => {
        const splitTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "There is no taste. If you saw the movie, he just sat down on Drive with Jim Farley in your podcast app.",
            segments: [
                { id: 0, start: 40, end: 50, text: "There is no taste." },
                { id: 1, start: 50, end: 56, text: "If you saw the movie," },
                { id: 2, start: 56, end: 62, text: "he designed the action and he just" },
                {
                    id: 3,
                    start: 62,
                    end: 95,
                    text: "sat down on Drive with Jim Farley, search in your podcast app.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 120, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-split",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 3, // mid-sentence start ("sat down...")
                                                endSegmentId: 3,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "Drive with Jim Farley",
                                                reason: "Podcast promo",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(splitTrans, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(50);
        expect(result.ad_intervals[0].endSeconds).toBe(95);
    });

    it("snaps post-roll ad to EOF only when no spoken segments remain and deduplicates merged sponsors", () => {
        const snapped = normalizeAndMergeAdIntervals(
            [
                {
                    startSeconds: 100,
                    endSeconds: 140,
                    confidence: "high",
                    adType: "dynamic_insertion",
                    sponsor: "Monday.com",
                    reason: "Ad 1",
                },
                {
                    startSeconds: 140,
                    endSeconds: 180,
                    confidence: "high",
                    adType: "dynamic_insertion",
                    sponsor: "Monday.com, Ethos",
                    reason: "Ad 2",
                },
                {
                    startSeconds: 265,
                    endSeconds: 296.5,
                    confidence: "high",
                    adType: "dynamic_insertion",
                    sponsor: "Coca-Cola",
                    reason: "Post-roll DAI",
                },
            ],
            {
                durationSeconds: 300,
                postRollSnapSeconds: 8,
                lastSpokenEndSeconds: 296.5,
            }
        );

        expect(snapped[0].sponsor).toBe("Monday.com, Ethos");
        expect(snapped[1].endSeconds).toBe(300);

        // When a spoken host outro follows the ad, do NOT snap to EOF
        const unsnapped = normalizeAndMergeAdIntervals(
            [
                {
                    startSeconds: 265,
                    endSeconds: 294,
                    confidence: "high",
                    adType: "dynamic_insertion",
                    sponsor: "Coca-Cola",
                    reason: "Late ad before outro",
                },
            ],
            {
                durationSeconds: 300,
                postRollSnapSeconds: 8,
                lastSpokenEndSeconds: 299.5,
            }
        );
        expect(unsnapped[0].endSeconds).toBe(294);
    });

    it("instructs Pass 2 to walk forward through trailing closing URLs/taglines while keeping exact refined bounds", async () => {
        const tailTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Get started at Claude.ai slash discover. Check out Claude Pro to go further. Back at the courthouse.",
            segments: [
                {
                    id: 0,
                    start: 140,
                    end: 168,
                    text: "Get started with Claude at Claude.ai slash discover.",
                },
                {
                    id: 1,
                    start: 168,
                    end: 175,
                    text: "Check out Claude Pro to go further.",
                },
                {
                    id: 2,
                    start: 176,
                    end: 190,
                    text: "Back at the courthouse, detectives reviewed the files.",
                },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-tail",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 0,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Claude",
                                                    reason: "Claude URL CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 110, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-tail",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Claude",
                                                    reason: "Claude URL CTA + closing tagline",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(tailTrans, {
            client: mockClient as any,
        });
        const pass2System = mockClient.send.mock.calls[1][0].input.system
            .map((s: any) => s.text)
            .join("\n");
        expect(pass2System).toMatch(/repeated URL\/domain line/i);
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(140);
        expect(result.ad_intervals[0].endSeconds).toBe(175);
    });

    it("completes open mid-sentence Whisper splits on endSegmentId and prompts Pass 2 to keep all back-to-back sponsors", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Most AI tools are still answering questions while perplexity computer is completing full projects. This episode is brought to you by TrueCar. Link is in the show notes.",
            segments: [
                {
                    id: 0,
                    start: 100,
                    end: 130,
                    text: "Try Perplexity at pplx.ai slash cars. Most AI tools are still answering questions",
                },
                {
                    id: 1,
                    start: 130,
                    end: 135,
                    text: "while perplexity computer is completing full projects.",
                },
                {
                    id: 2,
                    start: 135,
                    end: 195,
                    text: "This episode is brought to you by TrueCar. Check TrueCar before you buy. Link is in the show notes.",
                },
                {
                    id: 3,
                    start: 195,
                    end: 240,
                    text: "Here is a good question for Nick about weight savings.",
                },
            ],
        };
        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 200, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1-only-first",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1, // mid-sentence split before lowercase #2 ("while...")
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Perplexity AI",
                                                    reason: "Perplexity CTA",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    stopReason: "tool_use",
                    usage: { inputTokens: 150, outputTokens: 60 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-both",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Perplexity AI",
                                                    reason: "Perplexity CTA",
                                                },
                                                {
                                                    startSegmentId: 3,
                                                    endSegmentId: 5,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "TrueCar",
                                                    reason: "TrueCar back-to-back sponsor read",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(trans, {
            client: mockClient as any,
        });
        const pass2Cmd = mockClient.send.mock.calls[1][0];
        expect(pass2Cmd.input.modelId).toBe("us.amazon.nova-pro-v1:0");
        const pass2System = pass2Cmd.input.system
            .map((s: any) => s.text)
            .join("\n");
        expect(pass2System).toMatch(/NEVER drop a back-to-back 2nd or 3rd sponsor read/i);
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(100);
        expect(result.ad_intervals[0].endSeconds).toBe(195);
        expect(result.ad_intervals[0].sponsor).toBe("Perplexity AI, TrueCar");
    });

    it("drops sponsorless dynamic_insertion hallucinations (e.g. false pre-roll over host intro)", async () => {
        const introTrans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Hello and welcome to this CarPod. Today we answer questions.",
            segments: [
                {
                    id: 0,
                    start: 0,
                    end: 55,
                    text: "Hello and welcome to a special holiday episode of this CarPod. Today we answer questions.",
                },
                {
                    id: 1,
                    start: 55,
                    end: 120,
                    text: "First question is about dream wedding cars.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 120, outputTokens: 35 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-hallucinated-preroll",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 0,
                                                confidence: "high",
                                                adType: "dynamic_insertion",
                                                reason: "Pre-roll ad block detected before the hosts' welcome.",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(introTrans, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toEqual([]);
    });

    it("formats [TURN] speaker-change markers from tinydiarize and strips raw chapter timestamps in Pass 1", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 120,
            text: "First host line. Second sentence. Guest replies here.",
            segments: [
                {
                    id: 0,
                    start: 0,
                    end: 10,
                    text: "First host line. Second sentence.",
                    speakerTurnNext: true,
                },
                {
                    id: 1,
                    start: 10,
                    end: 20,
                    text: "Guest replies here.",
                },
            ],
        };

        const { windows } = buildTranscriptWindows(trans);
        // speakerTurnNext must attach to the LAST sentence of the split segment so [TURN] prefixes the next speaker
        expect(windows[0].text).toContain("#0 [0:00]: First host line.");
        expect(windows[0].text).not.toContain("#1 [0:04]: [TURN]");
        expect(windows[0].text).toContain("#2 [0:10]: [TURN] Guest replies here.");

        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 100, outputTokens: 20 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-chapters",
                                    name: "record_ad_intervals",
                                    input: { ad_intervals: [] },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        await extractAdIntervals(trans, {
            refineBoundaries: false,
            episodeDescription:
                "Sponsors: Undrdog.com CHAPTERS: 00:11:29 Undrdog 00:54:32 Westside Collector Car Storage Expansion",
            client: mockClient as any,
        });
        const pass1User = mockClient.send.mock.calls[0][0].input.messages[0].content[0].text;
        expect(pass1User).toContain("Editorial Episode Topics");
        expect(pass1User).toContain("Westside Collector Car Storage Expansion");
        expect(pass1User).not.toContain("00:11:29");
        expect(pass1User).not.toContain("00:54:32");
    });

    it("keeps adjacent dynamic_insertion commercials separate from host_read during Pass 2 so URL-less jingles are not dropped", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Get a free quote at ethos.com slash cars. Application times may vary. Want to know the secret to making every holiday party better? Enjoy Coca-Cola. Ford GT41 is cool.",
            segments: [
                {
                    id: 0,
                    start: 100,
                    end: 130,
                    text: "Get a free quote at ethos.com slash cars.",
                },
                {
                    id: 1,
                    start: 130,
                    end: 133,
                    text: "Application times may vary.",
                },
                {
                    id: 2,
                    start: 133,
                    end: 155,
                    text: "Want to know the secret to making every holiday party better? Bring ice cold Coca-Cola. Enjoy Coca-Cola.",
                },
                {
                    id: 3,
                    start: 155,
                    end: 180,
                    text: "Ford GT41 is really cool.",
                },
            ],
        };

        const mockClient = {
            send: jest
                .fn()
                .mockResolvedValueOnce({
                    // Pass 1 emits Ethos (host_read) + Coca-Cola (dynamic_insertion) touching at 133s
                    stopReason: "tool_use",
                    usage: { inputTokens: 200, outputTokens: 50 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p1",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Ethos",
                                                    reason: "Ethos URL CTA",
                                                },
                                                {
                                                    startSegmentId: 3, // middle of split Coca-Cola
                                                    endSegmentId: 4,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Coca-Cola jingle",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    // Pass 2a: host_read refinement for Ethos
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-host",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 0,
                                                    endSegmentId: 1,
                                                    confidence: "high",
                                                    adType: "host_read",
                                                    sponsor: "Ethos",
                                                    reason: "Ethos read",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                })
                .mockResolvedValueOnce({
                    // Pass 2b: dynamic_insertion refinement for Coca-Cola
                    stopReason: "tool_use",
                    usage: { inputTokens: 120, outputTokens: 40 },
                    output: {
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    toolUse: {
                                        toolUseId: "p2-dyn",
                                        name: "record_ad_intervals",
                                        input: {
                                            ad_intervals: [
                                                {
                                                    startSegmentId: 2,
                                                    endSegmentId: 4,
                                                    confidence: "high",
                                                    adType: "dynamic_insertion",
                                                    sponsor: "Coca-Cola",
                                                    reason: "Coca-Cola commercial",
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
        };

        const result = await extractAdIntervals(trans, {
            client: mockClient as any,
        });
        // Pass 1 + Pass 2a (host_read) + Pass 2b (dynamic_insertion)
        expect(mockClient.send).toHaveBeenCalledTimes(3);
        expect(result.ad_intervals).toHaveLength(1);
        expect(result.ad_intervals[0].startSeconds).toBe(100);
        expect(result.ad_intervals[0].endSeconds).toBe(155);
        expect(result.ad_intervals[0].sponsor).toBe("Ethos, Coca-Cola");
    });

    it("does not walk open-sentence completion across bare conversational filler words after an ad", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 300,
            text: "Enjoy Coca-Cola. Well, no, no, no, yeah, the Valhalla is really cool.",
            segments: [
                { id: 0, start: 100, end: 120, text: "Bring delicious ice cold Coca-Cola. Enjoy Coca-Cola." },
                { id: 1, start: 120, end: 122, text: "Well," },
                { id: 2, start: 122, end: 124, text: "no, no, no, yeah," },
                { id: 3, start: 124, end: 128, text: "the Valhalla is really, really cool." },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 100, outputTokens: 30 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-filler",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 2, // split makes #2 = "Well,"
                                                confidence: "high",
                                                adType: "dynamic_insertion",
                                                sponsor: "Coca-Cola",
                                                reason: "Coca-Cola commercial",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(trans, {
            refineBoundaries: false,
            client: mockClient as any,
        });
        expect(result.ad_intervals).toHaveLength(1);
        // Must NOT walk past "Well," (122s) into "no, no, no, yeah, the Valhalla is really, really cool." (128s)
        expect(result.ad_intervals[0].endSeconds).toBe(122);
    });

    it("rejects long CTA-less guest-business segments that only contain a playful 'brought to you by' intro", async () => {
        const trans: NormalizedTranscription = {
            durationSeconds: 400,
            text: "It's time for the segment brought to you by West Side Collector Car Storage. We are expanding our South Bay facility and adding 80 spaces. How many people work with you? Ten.",
            segments: [
                {
                    id: 0,
                    start: 100,
                    end: 160,
                    text: "It's time for the talk cars segment, which of course is brought to you by West Side Collector Car Storage. We offer space and time.",
                },
                {
                    id: 1,
                    start: 160,
                    end: 230,
                    text: "I'm doubling the size of our South Bay facility and adding 80 spaces. How many people work with you? Ten across both stores.",
                },
            ],
        };
        const mockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 150, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-guest-fp",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 3,
                                                confidence: "high",
                                                adType: "host_read",
                                                sponsor: "West Side Collector Car Storage",
                                                reason: "Guest business plug",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };

        const result = await extractAdIntervals(trans, {
            refineBoundaries: false,
            episodeDescription:
                "Thank you to our sponsors! Undrdog - Undrdog.com Ethos - ethos.com/CARS CHAPTERS: 00:54:32 Westside Collector Car Storage Expansion",
            client: mockClient as any,
        });
        expect(result.ad_intervals).toEqual([]);

        // Also rejected even if the model mislabels the guest-business chapter as dynamic_insertion
        const dynMockClient = {
            send: jest.fn().mockResolvedValueOnce({
                stopReason: "tool_use",
                usage: { inputTokens: 150, outputTokens: 40 },
                output: {
                    message: {
                        role: "assistant",
                        content: [
                            {
                                toolUse: {
                                    toolUseId: "p1-guest-dyn-fp",
                                    name: "record_ad_intervals",
                                    input: {
                                        ad_intervals: [
                                            {
                                                startSegmentId: 0,
                                                endSegmentId: 3,
                                                confidence: "high",
                                                adType: "dynamic_insertion",
                                                sponsor: "West Side Collector Car Store",
                                                reason: "Guest business plug mislabeled dynamic",
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            }),
        };
        const dynResult = await extractAdIntervals(trans, {
            refineBoundaries: false,
            episodeDescription:
                "Thank you to our sponsors! Undrdog - Undrdog.com Ethos - ethos.com/CARS CHAPTERS: 00:54:32 Westside Collector Car Storage Expansion",
            client: dynMockClient as any,
        });
        expect(dynResult.ad_intervals).toEqual([]);
    });
});
