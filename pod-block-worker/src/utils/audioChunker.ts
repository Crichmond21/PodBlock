import * as fs from "fs";

export interface AudioChunk {
    chunkIndex: number;
    s3Key: string;
    startByte: number;
    endByte: number;
    durationSeconds?: number;
}

export interface ChunkingResult {
    totalChunks: number;
    totalSize: number;
    chunks: AudioChunk[];
}

export interface WavHeaderInfo {
    audioFormat: number;
    numChannels: number;
    sampleRate: number;
    byteRate: number;
    blockAlign: number;
    bitsPerSample: number;
    dataStartByte: number;
    dataEndByte: number;
}

export interface TranscriptionSegment {
    id: number;
    start: number;
    end: number;
    text: string;
    /** True when tinydiarize (`-tdrz`) detects a speaker change right after this segment. */
    speakerTurnNext?: boolean;
}

export interface NormalizedTranscription {
    text: string;
    segments: TranscriptionSegment[];
    durationSeconds?: number;
}

/**
 * Parses RIFF/WAVE subchunks to locate the `fmt ` and `data` chunks safely,
 * even when encoders (such as ffmpeg) include extra metadata chunks like LIST/INFO.
 */
export function parseWavInfo(wavFilePath: string): WavHeaderInfo {
    const fileStats = fs.statSync(wavFilePath);
    const totalSize = fileStats.size;

    if (totalSize < 12) {
        throw new Error(`Invalid WAV file (${wavFilePath}): file smaller than 12 bytes`);
    }

    const fd = fs.openSync(wavFilePath, "r");
    try {
        const riffHeader = Buffer.alloc(12);
        fs.readSync(fd, riffHeader, 0, 12, 0);

        const riffId = riffHeader.toString("ascii", 0, 4);
        const waveId = riffHeader.toString("ascii", 8, 12);
        if (riffId !== "RIFF" || waveId !== "WAVE") {
            throw new Error(`Invalid WAV file (${wavFilePath}): missing RIFF/WAVE header`);
        }

        let fmt: Omit<WavHeaderInfo, "dataStartByte" | "dataEndByte"> | null = null;
        let dataStartByte: number | null = null;
        let dataEndByte: number | null = null;

        let offset = 12;
        const subchunkHeader = Buffer.alloc(8);

        while (offset + 8 <= totalSize) {
            const bytesRead = fs.readSync(fd, subchunkHeader, 0, 8, offset);
            if (bytesRead < 8) {
                break;
            }

            const chunkId = subchunkHeader.toString("ascii", 0, 4);
            const chunkSize = subchunkHeader.readUInt32LE(4);
            const payloadStart = offset + 8;

            if (chunkId === "fmt ") {
                if (chunkSize < 16 || payloadStart + 16 > totalSize) {
                    throw new Error(`Invalid WAV file (${wavFilePath}): truncated fmt chunk`);
                }
                const fmtBuf = Buffer.alloc(16);
                fs.readSync(fd, fmtBuf, 0, 16, payloadStart);

                fmt = {
                    audioFormat: fmtBuf.readUInt16LE(0),
                    numChannels: fmtBuf.readUInt16LE(2),
                    sampleRate: fmtBuf.readUInt32LE(4),
                    byteRate: fmtBuf.readUInt32LE(8),
                    blockAlign: fmtBuf.readUInt16LE(12),
                    bitsPerSample: fmtBuf.readUInt16LE(14),
                };
            } else if (chunkId === "data") {
                dataStartByte = payloadStart;
                // Handle streaming/unfinalized headers where chunkSize is 0xffffffff
                dataEndByte =
                    chunkSize === 0xffffffff
                        ? totalSize
                        : Math.min(payloadStart + chunkSize, totalSize);
            }

            if (fmt && dataStartByte !== null && dataEndByte !== null) {
                break;
            }

            // RIFF subchunks are padded to even byte boundaries
            const nextOffset = payloadStart + chunkSize + (chunkSize % 2);
            if (nextOffset <= offset) {
                break;
            }
            offset = nextOffset;
        }

        if (!fmt) {
            throw new Error(`Invalid WAV file (${wavFilePath}): missing fmt chunk`);
        }
        if (dataStartByte === null || dataEndByte === null) {
            throw new Error(`Invalid WAV file (${wavFilePath}): missing data chunk`);
        }
        if (fmt.sampleRate <= 0 || fmt.blockAlign <= 0) {
            throw new Error(
                `Invalid WAV file (${wavFilePath}): sampleRate=${fmt.sampleRate}, blockAlign=${fmt.blockAlign}`
            );
        }

        return {
            ...fmt,
            dataStartByte,
            dataEndByte,
        };
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Chunks a WAV file into targetChunkSizeMB segments aligned on sample boundaries.
 * Returns metadata about chunks for parallel transcription.
 */
export async function chunkWavFile(
    wavFilePath: string,
    episodeId: string,
    podcastId: string,
    targetChunkSizeMB: number = 10
): Promise<ChunkingResult> {
    const CHUNK_SIZE_BYTES = targetChunkSizeMB * 1024 * 1024;
    const totalSize = fs.statSync(wavFilePath).size;
    const wavInfo = parseWavInfo(wavFilePath);

    const { sampleRate, blockAlign, dataStartByte, dataEndByte } = wavInfo;
    const bytesPerSecond = sampleRate * blockAlign;

    const chunks: AudioChunk[] = [];
    let currentByte = dataStartByte;
    let chunkIndex = 0;

    while (currentByte < dataEndByte) {
        let chunkEndByte = Math.min(currentByte + CHUNK_SIZE_BYTES, dataEndByte);

        // Align to block boundary (sample boundary)
        const bytesFromAudioStart = chunkEndByte - dataStartByte;
        const alignedEndByte =
            dataStartByte + Math.floor(bytesFromAudioStart / blockAlign) * blockAlign;
        chunkEndByte = Math.min(alignedEndByte, dataEndByte);

        if (chunkEndByte <= currentByte) {
            chunkEndByte = dataEndByte;
        }

        // Per-chunk duration (not cumulative from start of file)
        const chunkAudioBytes = chunkEndByte - currentByte;
        const durationSeconds = chunkAudioBytes / bytesPerSecond;

        chunks.push({
            chunkIndex,
            s3Key: `${podcastId}/${episodeId}/chunks/chunk_${chunkIndex}.wav`,
            startByte: currentByte,
            endByte: chunkEndByte,
            durationSeconds,
        });

        currentByte = chunkEndByte;
        chunkIndex++;
    }

    return {
        totalChunks: chunks.length,
        totalSize,
        chunks,
    };
}

/**
 * Extracts a single chunk from a WAV file and writes it with a clean 44-byte PCM WAV header.
 */
export async function extractWavChunk(
    sourcePath: string,
    outputPath: string,
    startByte: number,
    endByte: number
): Promise<void> {
    const wavInfo = parseWavInfo(sourcePath);
    const chunkSize = endByte - startByte;
    if (chunkSize <= 0) {
        throw new Error(`Invalid WAV chunk range: startByte=${startByte}, endByte=${endByte}`);
    }

    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + chunkSize, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16); // Standard PCM fmt chunk size
    header.writeUInt16LE(wavInfo.audioFormat, 20);
    header.writeUInt16LE(wavInfo.numChannels, 22);
    header.writeUInt32LE(wavInfo.sampleRate, 24);
    header.writeUInt32LE(wavInfo.byteRate, 28);
    header.writeUInt16LE(wavInfo.blockAlign, 32);
    header.writeUInt16LE(wavInfo.bitsPerSample, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(chunkSize, 40);

    const chunkData = Buffer.alloc(chunkSize);
    const fd = fs.openSync(sourcePath, "r");
    try {
        fs.readSync(fd, chunkData, 0, chunkSize, startByte);
    } finally {
        fs.closeSync(fd);
    }

    const outputFd = fs.openSync(outputPath, "w");
    try {
        fs.writeSync(outputFd, header);
        fs.writeSync(outputFd, chunkData);
    } finally {
        fs.closeSync(outputFd);
    }
}

function parseWhisperTimestamp(value: unknown): number {
    if (typeof value !== "string") {
        return 0;
    }
    const match = value.trim().match(/^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/);
    if (!match) {
        return 0;
    }
    const [, hours, minutes, seconds, millis] = match;
    return (
        Number(hours) * 3600 +
        Number(minutes) * 60 +
        Number(seconds) +
        Number(millis.padEnd(3, "0")) / 1000
    );
}

/**
 * Normalizes whisper.cpp JSON output (`-oj`: `{ transcription: [...] }`) or
 * legacy `{ text, segments }` output into a unified shape with timestamps in seconds.
 */
export function normalizeWhisperOutput(
    raw: unknown,
    durationSeconds?: number
): NormalizedTranscription {
    if (!raw || typeof raw !== "object") {
        throw new Error("Invalid whisper transcription output: expected JSON object");
    }

    const obj = raw as Record<string, any>;

    if (Array.isArray(obj.transcription)) {
        const segments: TranscriptionSegment[] = obj.transcription.map(
            (entry: Record<string, any>, index: number) => {
                const start =
                    typeof entry?.offsets?.from === "number"
                        ? entry.offsets.from / 1000
                        : parseWhisperTimestamp(entry?.timestamps?.from);
                const end =
                    typeof entry?.offsets?.to === "number"
                        ? entry.offsets.to / 1000
                        : parseWhisperTimestamp(entry?.timestamps?.to);
                const text = typeof entry?.text === "string" ? entry.text.trim() : "";
                const speakerTurnNext = entry?.speaker_turn_next === true;

                return {
                    id: index,
                    start,
                    end,
                    text,
                    ...(speakerTurnNext ? { speakerTurnNext: true } : {}),
                };
            }
        );

        const text = segments
            .map((seg) => seg.text)
            .filter(Boolean)
            .join(" ");

        return {
            text,
            segments,
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        };
    }

    if (typeof obj.text === "string") {
        const segments: TranscriptionSegment[] = Array.isArray(obj.segments)
            ? obj.segments.map((seg: Record<string, any>, index: number) => ({
                  id: typeof seg?.id === "number" ? seg.id : index,
                  start: typeof seg?.start === "number" ? seg.start : 0,
                  end: typeof seg?.end === "number" ? seg.end : 0,
                  text: typeof seg?.text === "string" ? seg.text.trim() : "",
                  ...(seg?.speakerTurnNext === true || seg?.speaker_turn_next === true
                      ? { speakerTurnNext: true }
                      : {}),
              }))
            : [];

        return {
            text: obj.text.trim(),
            segments,
            ...(durationSeconds !== undefined
                ? { durationSeconds }
                : typeof obj.durationSeconds === "number"
                  ? { durationSeconds: obj.durationSeconds }
                  : {}),
        };
    }

    throw new Error(
        `Unsupported whisper JSON format: expected "transcription" array or "text" string (keys: ${Object.keys(obj).join(", ")})`
    );
}

/**
 * Merges multiple transcription results from chunks in order,
 * shifting segment timestamps by cumulative chunk audio duration in seconds.
 */
export function mergeTranscriptions(
    transcriptionJsons: unknown[],
    chunkDurationsSeconds?: Array<number | undefined>
): NormalizedTranscription {
    const textParts: string[] = [];
    const mergedSegments: TranscriptionSegment[] = [];
    let idOffset = 0;
    let timeOffsetSeconds = 0;

    for (let i = 0; i < transcriptionJsons.length; i++) {
        const normalized = normalizeWhisperOutput(transcriptionJsons[i]);

        if (normalized.text) {
            textParts.push(normalized.text);
        }

        let maxSegmentEnd = 0;
        for (const seg of normalized.segments) {
            mergedSegments.push({
                ...seg,
                id: idOffset + seg.id,
                start: Number((seg.start + timeOffsetSeconds).toFixed(3)),
                end: Number((seg.end + timeOffsetSeconds).toFixed(3)),
            });
            if (seg.end > maxSegmentEnd) {
                maxSegmentEnd = seg.end;
            }
        }

        idOffset += normalized.segments.length;

        const explicitDuration = chunkDurationsSeconds?.[i] ?? normalized.durationSeconds;
        timeOffsetSeconds +=
            typeof explicitDuration === "number" && explicitDuration > 0
                ? explicitDuration
                : maxSegmentEnd;
    }

    return {
        text: textParts.join(" "),
        segments: mergedSegments,
        ...(timeOffsetSeconds > 0 ? { durationSeconds: Number(timeOffsetSeconds.toFixed(3)) } : {}),
    };
}
