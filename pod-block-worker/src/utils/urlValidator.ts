import axios from "axios";
import * as dns from "dns/promises";
import * as fs from "fs";
import * as net from "net";

export type DnsLookupFn = (
    hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) =>
    dns.lookup(hostname, { all: true });

function ipv4ToInt(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let num = 0;
    for (const part of parts) {
        if (!/^\d+$/.test(part)) return null;
        const octet = Number(part);
        if (octet < 0 || octet > 255) return null;
        num = (num << 8) | octet;
    }
    return num >>> 0;
}

function inCidr4(ipInt: number, baseIp: string, prefixLen: number): boolean {
    const baseInt = ipv4ToInt(baseIp);
    if (baseInt === null) return false;
    const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
    return (ipInt & mask) === (baseInt & mask);
}

/**
 * Returns true if an IPv4 or IPv6 address is loopback, private, link-local (AWS IMDS),
 * CGNAT, multicast, or otherwise non-publicly-routable.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
    const trimmed = ip.trim().toLowerCase();

    // Unwrap IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254)
    if (trimmed.startsWith("::ffff:")) {
        const v4Part = trimmed.slice("::ffff:".length);
        if (net.isIPv4(v4Part)) {
            return isPrivateOrReservedIp(v4Part);
        }
    }

    if (net.isIPv4(trimmed)) {
        const ipInt = ipv4ToInt(trimmed);
        if (ipInt === null) return true;
        return (
            inCidr4(ipInt, "0.0.0.0", 8) || // "This" network
            inCidr4(ipInt, "10.0.0.0", 8) || // RFC1918
            inCidr4(ipInt, "100.64.0.0", 10) || // CGNAT
            inCidr4(ipInt, "127.0.0.0", 8) || // Loopback
            inCidr4(ipInt, "169.254.0.0", 16) || // Link-local / AWS IMDS
            inCidr4(ipInt, "172.16.0.0", 12) || // RFC1918
            inCidr4(ipInt, "192.0.0.0", 24) || // IETF protocol assignments
            inCidr4(ipInt, "192.0.2.0", 24) || // TEST-NET-1
            inCidr4(ipInt, "192.168.0.0", 16) || // RFC1918
            inCidr4(ipInt, "198.18.0.0", 15) || // Benchmarking
            inCidr4(ipInt, "198.51.100.0", 24) || // TEST-NET-2
            inCidr4(ipInt, "203.0.113.0", 24) || // TEST-NET-3
            inCidr4(ipInt, "224.0.0.0", 4) || // Multicast
            inCidr4(ipInt, "240.0.0.0", 4) // Reserved / broadcast
        );
    }

    if (net.isIPv6(trimmed)) {
        if (trimmed === "::" || trimmed === "::1") return true;
        if (trimmed.startsWith("fc") || trimmed.startsWith("fd")) return true; // fc00::/7 ULA
        if (
            trimmed.startsWith("fe8") ||
            trimmed.startsWith("fe9") ||
            trimmed.startsWith("fea") ||
            trimmed.startsWith("feb")
        ) {
            return true; // fe80::/10 link-local
        }
        if (trimmed.startsWith("ff")) return true; // Multicast
        return false;
    }

    return true;
}

/**
 * Validates that a URL uses http/https on standard ports, has no embedded credentials,
 * and resolves strictly to public IP addresses (blocking SSRF against IMDS/private networks).
 */
export async function assertSafeExternalUrl(
    rawUrl: string,
    dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<URL> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error("Invalid URL format");
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
    }

    if (parsed.username || parsed.password) {
        throw new Error("URLs with embedded credentials are not allowed");
    }

    if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
        throw new Error(`Unsupported port in URL: ${parsed.port}`);
    }

    const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
    if (!hostname) {
        throw new Error("URL hostname is empty");
    }

    if (net.isIP(hostname) !== 0) {
        if (isPrivateOrReservedIp(hostname)) {
            throw new Error(`Blocked private/reserved IP address: ${hostname}`);
        }
        return parsed;
    }

    const records = await dnsLookup(hostname);
    if (!records || records.length === 0) {
        throw new Error(`DNS resolution returned no records for ${hostname}`);
    }

    for (const record of records) {
        if (isPrivateOrReservedIp(record.address)) {
            throw new Error(
                `Blocked DNS resolution to private/reserved IP (${record.address}) for ${hostname}`
            );
        }
    }

    return parsed;
}

export interface SafeDownloadOptions {
    maxRedirects?: number;
    maxBytes?: number;
    timeoutMs?: number;
    dnsLookup?: DnsLookupFn;
}

export const DEFAULT_MAX_REDIRECTS = 15;

/**
 * Downloads a remote audio file to disk with manual redirect validation at every hop
 * (preventing open-redirect SSRF bypasses) and strict size/timeout limits.
 */
export async function safeDownloadAudioToFile(
    url: string,
    destPath: string,
    options: SafeDownloadOptions = {}
): Promise<void> {
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const maxBytes = options.maxBytes ?? 500 * 1024 * 1024; // 500 MB
    const timeoutMs = options.timeoutMs ?? 300_000;
    const dnsLookup = options.dnsLookup ?? defaultDnsLookup;

    let currentUrl = url;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        await assertSafeExternalUrl(currentUrl, dnsLookup);

        const response = await axios({
            method: "get",
            url: currentUrl,
            responseType: "stream",
            timeout: timeoutMs,
            maxRedirects: 0,
            headers: {
                "User-Agent": "PodBlock/1.0",
            },
            validateStatus: (status) => status >= 200 && status < 400,
        });

        if (response.status >= 300 && response.status < 400) {
            response.data?.destroy?.();
            const location = response.headers?.location;
            if (!location || typeof location !== "string") {
                throw new Error(`Redirect (${response.status}) missing Location header`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        const contentLengthHeader = response.headers?.["content-length"];
        if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
            response.data?.destroy?.();
            throw new Error(
                `Remote file exceeds max allowed size (${contentLengthHeader} > ${maxBytes} bytes)`
            );
        }

        let downloadedBytes = 0;
        const writer = fs.createWriteStream(destPath);

        await new Promise<void>((resolve, reject) => {
            const stream = response.data;
            stream.on("data", (chunk: Buffer) => {
                downloadedBytes += chunk.length;
                if (downloadedBytes > maxBytes) {
                    stream.destroy(
                        new Error(`Remote file exceeded max size (${maxBytes} bytes)`)
                    );
                }
            });
            stream.on("error", reject);
            writer.on("error", reject);
            writer.on("finish", resolve);
            stream.pipe(writer);
        });

        return;
    }

    throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
}

export interface SafeFetchTextResult {
    status: number;
    data: string;
    etag?: string;
    lastModified?: string;
}

/**
 * Fetches text/XML/JSON along with HTTP status and conditional-cache headers
 * (`ETag`, `Last-Modified`), supporting optional `304 Not Modified` responses.
 */
export async function safeFetchTextWithMetadata(
    url: string,
    options: SafeDownloadOptions & {
        headers?: Record<string, string>;
        allowNotModified?: boolean;
    } = {}
): Promise<SafeFetchTextResult> {
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const maxBytes = options.maxBytes ?? 25 * 1024 * 1024; // 25 MB
    const timeoutMs = options.timeoutMs ?? 10_000;
    const dnsLookup = options.dnsLookup ?? defaultDnsLookup;

    let currentUrl = url;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        await assertSafeExternalUrl(currentUrl, dnsLookup);

        const response = await axios({
            method: "get",
            url: currentUrl,
            responseType: "text",
            timeout: timeoutMs,
            maxBytes,
            maxContentLength: maxBytes,
            maxRedirects: 0,
            headers: options.headers,
            validateStatus: (status: number) =>
                (status >= 200 && status < 400) ||
                (options.allowNotModified === true && status === 304),
        } as any);

        if (response.status >= 300 && response.status < 400) {
            if (response.status === 304 && options.allowNotModified) {
                return {
                    status: 304,
                    data: "",
                    etag:
                        typeof response.headers?.etag === "string"
                            ? response.headers.etag
                            : undefined,
                    lastModified:
                        typeof response.headers?.["last-modified"] === "string"
                            ? response.headers["last-modified"]
                            : undefined,
                };
            }
            const location = response.headers?.location;
            if (!location || typeof location !== "string") {
                throw new Error(`Redirect (${response.status}) missing Location header`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        const data =
            typeof response.data === "string"
                ? response.data
                : JSON.stringify(response.data);

        return {
            status: response.status,
            data,
            etag:
                typeof response.headers?.etag === "string"
                    ? response.headers.etag
                    : undefined,
            lastModified:
                typeof response.headers?.["last-modified"] === "string"
                    ? response.headers["last-modified"]
                    : undefined,
        };
    }

    throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
}

/**
 * Fetches text/XML/JSON from an external URL with SSRF protection at every redirect hop
 * and strict size/timeout bounds.
 */
export async function safeFetchText(
    url: string,
    options: SafeDownloadOptions & { headers?: Record<string, string> } = {}
): Promise<string> {
    const res = await safeFetchTextWithMetadata(url, options);
    return res.data;
}
