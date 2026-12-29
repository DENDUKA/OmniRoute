import assert from "node:assert/strict";
import test from "node:test";
import {
  createPreparedRequestLogger,
  runWithCapture,
} from "../../open-sse/utils/providerRequestLogging.ts";
import {
  currentOutboundAttempt,
  observeProviderHttpSend,
} from "../../open-sse/utils/providerHttpAttempts.ts";

const meta = {
  provider: "antigravity",
  model: "test-model",
  connectionId: "test-connection",
  endpoint: "antigravity_generate" as const,
};

test("physical sends carry distinct ids and the originating noLog policy", async () => {
  const capture = createPreparedRequestLogger(
    { logTargetRequest() {} },
    { id: "test", model: "test-model", provider: "antigravity", connectionId: null },
    true
  );
  const contexts: Array<NonNullable<ReturnType<typeof currentOutboundAttempt>>> = [];
  await runWithCapture(capture, async () => {
    await Promise.all(
      [0, 1].map(() =>
        observeProviderHttpSend(meta, async () => {
          await Promise.resolve();
          const current = currentOutboundAttempt();
          assert.ok(current);
          contexts.push(current);
          return new Response("ok");
        })
      )
    );
  });
  assert.equal(contexts.length, 2);
  assert.notEqual(contexts[0].id, contexts[1].id);
  assert.ok(contexts.every((context) => context.noLog));
  assert.equal(currentOutboundAttempt(), undefined);
});

test("missing privacy context fails closed", async () => {
  await observeProviderHttpSend(meta, async () => {
    assert.equal(currentOutboundAttempt()?.noLog, true);
    return new Response("ok");
  });
});

test("work left running by a completed send cannot retain the attempt context", async () => {
  let release!: () => void;
  let late: Promise<ReturnType<typeof currentOutboundAttempt>> | undefined;
  await observeProviderHttpSend(meta, async () => {
    late = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => currentOutboundAttempt());
    return new Response("ok");
  });
  release();
  assert.equal(await late, undefined);
});

test("a request explicitly allowing logging carries that choice", async () => {
  const capture = createPreparedRequestLogger(
    { logTargetRequest() {} },
    { id: "allowed", model: "test-model", provider: "antigravity", connectionId: null },
    false
  );
  await runWithCapture(capture, () =>
    observeProviderHttpSend(meta, async () => {
      assert.equal(currentOutboundAttempt()?.noLog, false);
      return new Response("ok");
    })
  );
});
