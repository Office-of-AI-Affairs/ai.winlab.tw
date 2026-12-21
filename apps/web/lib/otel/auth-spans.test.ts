import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { type Attributes, SpanStatusCode, trace } from "@opentelemetry/api";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";

// Guards patches/@better-auth%2Fcore@*.patch: a better-auth upgrade that
// drops the patch turns every expired token back into an error span.
type Recorded = { name: string; status?: SpanStatusCode; attributes: Attributes; exceptions: number; ended: boolean };

/** Sends one request through Better Auth and returns the endpoint's own span. */
async function handlerSpan(error: Error): Promise<{ http: number; span: Recorded }> {
  const spans: Recorded[] = [];
  const startSpan = (name: string) => {
    const seen: Recorded = { name, attributes: {}, exceptions: 0, ended: false };
    spans.push(seen);
    return {
      setAttribute: (key: string, value: string | number) => void (seen.attributes[key] = value),
      setStatus: ({ code }: { code: SpanStatusCode }) => void (seen.status = code),
      recordException: () => void (seen.exceptions += 1),
      end: () => void (seen.ended = true),
    };
  };
  const tracer = {
    startSpan,
    startActiveSpan: (name: string, ...rest: unknown[]) =>
      (rest.at(-1) as (span: unknown) => unknown)(startSpan(name)),
  };
  trace.setGlobalTracerProvider({ getTracer: () => tracer } as unknown as Parameters<
    typeof trace.setGlobalTracerProvider
  >[0]);

  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "a-test-secret-that-is-at-least-32-characters",
    logger: { disabled: true },
    plugins: [
      {
        id: "refusal-test",
        endpoints: {
          refuse: createAuthEndpoint("/refuse", { method: "GET" }, async () => {
            throw error;
          }),
        },
      },
    ],
  });
  const response = await auth.handler(new Request("http://localhost:3000/api/auth/refuse"));
  const span = spans.find((s) => s.name === "handler /refuse");
  assert.ok(span, `no handler span in ${spans.map((s) => s.name).join(", ")}`);
  assert.equal(span.ended, true);
  return { http: response.status, span };
}

describe("Better Auth handler spans", () => {
  // Better Auth starts loading the OpenTelemetry API at the first span and
  // records nothing until it is there.
  before(async () => {
    await betterAuth({
      baseURL: "http://localhost:3000",
      secret: "a-test-secret-that-is-at-least-32-characters",
      logger: { disabled: true },
    }).handler(new Request("http://localhost:3000/api/auth/ok"));
    await import("@opentelemetry/api");
  });
  afterEach(() => trace.disable());

  for (const [status, code] of [
    ["BAD_REQUEST", 400],
    ["UNAUTHORIZED", 401],
  ] as const) {
    test(`an expected ${code} is not an error and keeps its status code`, async () => {
      const { http, span } = await handlerSpan(new APIError(status));
      assert.equal(http, code);
      assert.notEqual(span.status, SpanStatusCode.ERROR);
      assert.equal(span.exceptions, 0);
      assert.equal(span.attributes["http.response.status_code"], code);
    });
  }

  test("a 500 is an error", async () => {
    const { http, span } = await handlerSpan(new APIError("INTERNAL_SERVER_ERROR"));
    assert.equal(http, 500);
    assert.equal(span.status, SpanStatusCode.ERROR);
    assert.equal(span.exceptions, 1);
  });

  test("an unexpected exception is an error", async () => {
    const { http, span } = await handlerSpan(new Error("connection refused"));
    assert.equal(http, 500);
    assert.equal(span.status, SpanStatusCode.ERROR);
    assert.equal(span.exceptions, 1);
  });
});
