const maximumMessageLength = 2_000;
const maximumStackLength = 6_000;
const maximumStackLines = 20;
const maximumUrlLength = 2_048;
const maximumContextValueLength = 1_000;

const allowedReportKeys = new Set(["message", "stack", "url", "timestamp", "context"]);
const allowedContextKeys = new Set(["component", "digest", "errorInfo", "type", "filename", "lineno", "colno"]);
const labelledCoordinatePattern = /\b(lat(?:itude)?|lng|lon(?:gitude)?)\s*[:=]\s*-?\d{1,3}(?:[.,]\d+)?/gi;
const danishCoordinatePairPattern = /\b5[4-8](?:\.\d{2,})\s*[,;/|]\s*(?:[7-9]|1[0-6])(?:\.\d{2,})\b/g;
const danishAddressPattern = /\b[\p{L}][\p{L} .'-]{1,48}(?:vej|gade|all[ée]|boulevard|plads|stræde|torv|vænget|parken|bakken|engen|holmen)\s+\d{1,4}[a-z]?(?:(?:,|\s)\s*\d{4}\s+[\p{L}][\p{L} .'-]{1,40})?/giu;
const embeddedUrlPattern = /https?:\/\/[^\s"'<>]+/gi;

export type SanitizedClientErrorReport = {
  message: string;
  stack?: string;
  url: string;
  timestamp: string;
  context?: Record<string, unknown>;
};

function truncate(value: string, maximumLength: number) {
  if (value.length <= maximumLength) return value;
  return `${value.slice(0, maximumLength)}…[truncated]`;
}

export function stripUrlQuery(value: string) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value.split(/[?#]/, 1)[0] ?? "";
  }
}

export function redactPotentialLocationData(value: string) {
  return value
    .replace(embeddedUrlPattern, (url) => stripUrlQuery(url))
    .replace(labelledCoordinatePattern, "$1=[location redacted]")
    .replace(danishCoordinatePairPattern, "[coordinates redacted]")
    .replace(danishAddressPattern, "[address redacted]");
}

function sanitizeContext(context: unknown) {
  if (!context || typeof context !== "object" || Array.isArray(context)) return undefined;

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (!allowedContextKeys.has(key)) continue;
    if (typeof value === "string") {
      const locationSafeValue = key === "filename"
        ? stripUrlQuery(value)
        : redactPotentialLocationData(value);
      sanitized[key] = truncate(locationSafeValue, maximumContextValueLength);
    } else if (
      (key === "lineno" || key === "colno")
      && typeof value === "number"
      && Number.isSafeInteger(value)
      && value >= 0
      && value <= 10_000_000
    ) {
      sanitized[key] = value;
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeStack(value: unknown) {
  if (value === undefined) return undefined;
  const lines = String(value)
    .split(/\r?\n/)
    .slice(0, maximumStackLines)
    .map(redactPotentialLocationData);
  return truncate(lines.join("\n"), maximumStackLength);
}

const stackUrlPattern = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>]+/gi;
const extensionUrlPattern = /^(?:chrome|moz|safari-web|safari)-extension:\/\//i;

/**
 * True when every URL in the stack comes from a browser-extension scheme, so
 * no frame belongs to the site. A stack with no URLs, or with at least one
 * other URL (the site's own bundles), is not extension noise.
 */
function stackIsOnlyBrowserExtensionFrames(stack: unknown) {
  if (typeof stack !== "string") return false;
  const urls = stack.match(stackUrlPattern);
  return urls !== null && urls.every((url) => extensionUrlPattern.test(url));
}

/**
 * Errors from the messaging API of browser extensions (chrome.runtime /
 * browser.runtime). The site never calls it. In production (review 5,
 * 14 Dec 2026) "Invalid call to runtime.sendMessage(). Tab not found."
 * arrived as an unhandled rejection whose stack was the site's own chunk:
 * the rejection reason was not an Error, so the reporter built the Error
 * (and its stack) itself. The stack rule above cannot see those.
 */
const extensionMessagingPattern = /\bruntime\.(?:sendMessage|connect)\b|\bExtension context invalidated\b|\bReceiving end does not exist\b|\bmessage (?:port|channel) closed before a response was received\b/i;

/** Globals that crypto-wallet extensions inject into every page. The site uses none of them. */
const walletGlobalPattern = /\b(?:window\.)?ethereum\b/i;

/**
 * A wallet extension failing on its own injected global, e.g. "Cannot
 * redefine property: ethereum". Inline injected code reports the page URL as
 * its filename, so the filename rule below lets it through. A window error
 * located in one of the site's own bundles (/_next/) is kept, whatever it says.
 */
function isWalletGlobalNoise(message: string, context: unknown) {
  if (!walletGlobalPattern.test(message)) return false;
  if (!context || typeof context !== "object" || Array.isArray(context)) return true;
  const { filename } = context as Record<string, unknown>;
  return typeof filename !== "string" || !filename.includes("/_next/");
}

/**
 * Browser noise that says nothing about the site's own code. In production
 * (Vercel logs, 1 Nov 2026) about four in five reports were window errors
 * without a script URL from the page: the browser's muted cross-origin
 * "Script error." and stack overflows in injected extension code (filename
 * "undefined"). Errors from the site's own bundles always carry an
 * http(s) filename, so they are still reported and counted.
 */
function isForeignBrowserNoise(message: string, context: unknown, stack?: unknown) {
  if (message === "Script error." || message === "Script error") return true;
  if (stackIsOnlyBrowserExtensionFrames(stack)) return true;
  if (extensionMessagingPattern.test(message)) return true;
  if (isWalletGlobalNoise(message, context)) return true;
  if (!context || typeof context !== "object" || Array.isArray(context)) return false;

  const { type, filename } = context as Record<string, unknown>;
  if (type !== "window-error") return false;
  return typeof filename !== "string" || !/^https?:\/\//i.test(filename.trim());
}

function validTimestamp(value: unknown, now = Date.now()) {
  if (typeof value !== "string") return null;
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return null;
  if (timestamp > now + 5 * 60_000 || timestamp < now - 24 * 60 * 60_000) return null;
  return new Date(timestamp).toISOString();
}

export function parseAndSanitizeClientErrorReport(
  value: unknown,
  now = Date.now(),
): SanitizedClientErrorReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.some((key) => !allowedReportKeys.has(key))) return null;
  if (typeof raw.message !== "string" || raw.message.trim() === "") return null;

  if (isForeignBrowserNoise(raw.message.trim(), raw.context, raw.stack)) return null;

  const timestamp = validTimestamp(raw.timestamp, now);
  if (!timestamp) return null;

  const stack = sanitizeStack(raw.stack);
  const url = typeof raw.url === "string" ? stripUrlQuery(raw.url) : "";
  return {
    message: truncate(redactPotentialLocationData(raw.message.trim()), maximumMessageLength),
    ...(stack ? { stack } : {}),
    url: truncate(url, maximumUrlLength),
    timestamp,
    context: sanitizeContext(raw.context),
  };
}
