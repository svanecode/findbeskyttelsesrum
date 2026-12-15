import assert from "node:assert/strict";
import test from "node:test";

import { parseAndSanitizeClientErrorReport } from "../src/lib/errors/sanitize-client-error";

const now = Date.UTC(2026, 11, 14, 12);
const base = { url: "https://findbeskyttelsesrum.dk/", timestamp: new Date(now).toISOString() };
const ownChunk = "https://findbeskyttelsesrum.dk/_next/static/chunks/4bd1b696-abc.js";
const ownStack = `Error: x\n    at t.captureError (${ownChunk}:1:2345)\n    at ${ownChunk}:1:999`;

test("extension messaging API errors are filtered even when the stack is the site's own chunk", () => {
  for (const message of [
    "Invalid call to runtime.sendMessage(). Tab not found.",
    "Unhandled promise rejection: Error: Invalid call to runtime.sendMessage(). Tab not found.",
    "Unhandled promise rejection: Error: Extension context invalidated.",
    "Could not establish connection. Receiving end does not exist.",
    "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received",
    "The message port closed before a response was received.",
    "Error in invocation of runtime.connect(optional string extensionId, optional object connectInfo)",
  ]) {
    assert.equal(parseAndSanitizeClientErrorReport({
      ...base, message, stack: ownStack, context: { type: "unhandledrejection" },
    }, now), null, message);
  }
});

test("errors on wallet-injected globals are filtered when they are not located in the site's bundles", () => {
  for (const message of [
    "Cannot redefine property: ethereum",
    "Uncaught TypeError: Cannot set property ethereum of #<Window> which has only a getter",
    "undefined is not an object (evaluating 'window.ethereum.selectedAddress = undefined')",
    "Unhandled promise rejection: TypeError: window.ethereum.request is not a function",
  ]) {
    // Inline injected code: the browser reports the page URL as filename.
    assert.equal(parseAndSanitizeClientErrorReport({
      ...base, message, context: { type: "window-error", filename: "https://findbeskyttelsesrum.dk/naer-dig", lineno: 1, colno: 1 },
    }, now), null, message);
    assert.equal(parseAndSanitizeClientErrorReport({ ...base, message, stack: ownStack, context: { type: "unhandledrejection" } }, now), null, message);
  }
});

test("the new noise rules do not hide errors from the site's own code", () => {
  // A window error located in one of the site's bundles is kept, whatever it mentions.
  assert.ok(parseAndSanitizeClientErrorReport({
    ...base, message: "Cannot redefine property: ethereum", context: { type: "window-error", filename: ownChunk, lineno: 1, colno: 9 },
  }, now));
  // Ordinary errors with the page URL as filename, or words close to the patterns.
  for (const message of [
    "Cannot read properties of undefined (reading 'latitude')",
    "Unhandled promise rejection: TypeError: Failed to fetch",
    "Unhandled promise rejection: TypeError: Load failed",
    "Address lookup failed",
    "sendMessage is not a function",
    "The offline worker did not answer",
    "Minified React error #418; visit https://react.dev/errors/418",
    "ChunkLoadError: Loading chunk 123 failed.",
  ]) {
    assert.ok(parseAndSanitizeClientErrorReport({
      ...base, message, stack: ownStack, context: { type: "window-error", filename: "https://findbeskyttelsesrum.dk/naer-dig", lineno: 1, colno: 1 },
    }, now), message);
    assert.ok(parseAndSanitizeClientErrorReport({ ...base, message, stack: ownStack, context: { type: "unhandledrejection" } }, now), message);
  }
});
