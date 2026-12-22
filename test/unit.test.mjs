// Unit tests for the parts of flow-mcp that need no browser: run with `npm test` (it builds first).
// They load the built files in dist/, with the home and output folders pointed at a throwaway place.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-test-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = join(scratch, "out");
after(() => rmSync(scratch, { recursive: true, force: true }));

const { inEnglish } = await import("../dist/chrome.js");
const { CLASSIC_ASPECTS, IMAGE_ASPECTS, QUOTE_LINK, extensionOf, matchScenes, newestNanoBanana } = await import("../dist/flow.js");
const { alignText } = await import("../dist/captions.js");
const { LocalCore, shapes } = await import("../dist/core.js");
const { z } = await import("zod");

describe("inEnglish", () => {
  test("adds hl=en and keeps the rest of the address", () => {
    assert.equal(inEnglish("https://flow.google.com/project/abc?x=1"), "https://flow.google.com/project/abc?x=1&hl=en");
  });
  test("replaces another language", () => {
    assert.equal(inEnglish("https://flow.google.com/?hl=es"), "https://flow.google.com/?hl=en");
  });
});

describe("newestNanoBanana", () => {
  test("picks Nano Banana 3 from the December 2026 menu", () => {
    const menu = ["🍌 Nano Banana Pro Leaving Dec 22", "🍌 Nano Banana 2 Lite", "🍌 Nano Banana 2.1", "🍌 Nano Banana 3"];
    assert.equal(newestNanoBanana(menu), 3);
  });
  test("never picks a Lite model", () => {
    assert.equal(newestNanoBanana(["Nano Banana 2.1", "Nano Banana 2.5 Lite"]), 0);
  });
  test("compares version numbers, not text", () => {
    assert.equal(newestNanoBanana(["Nano Banana 2.9", "Nano Banana 2.10"]), 1);
  });
  test("returns -1 when there is no Nano Banana", () => {
    assert.equal(newestNanoBanana(["Imagen 4", ""]), -1);
  });
});

describe("image shapes", () => {
  test("14 shapes, the five classic ones among them", () => {
    assert.equal(IMAGE_ASPECTS.length, 14);
    for (const a of CLASSIC_ASPECTS) assert.ok(IMAGE_ASPECTS.includes(a), a);
  });
});

describe("credit quote link", () => {
  test("matches Flow's quote", () => {
    for (const text of ["12 credits", "1 credit", "1,200 credits"]) assert.match(text, QUOTE_LINK);
  });
  test("ignores the low-balance banner", () => {
    for (const text of ["Add AI credits", "credits", "Get more credits"]) assert.doesNotMatch(text, QUOTE_LINK);
  });
});

describe("extensionOf", () => {
  const cases = {
    ".jpeg": [0xff, 0xd8, 0xff, 0xe0],
    ".png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ".webp": [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")],
    ".mp4": [0, 0, 0, 0x20, ...Buffer.from("ftypisom")],
    ".gif": [...Buffer.from("GIF89a")],
    ".zip": [0x50, 0x4b, 0x03, 0x04],
    ".bin": [...Buffer.from("hello there")],
  };
  for (const [ext, bytes] of Object.entries(cases)) {
    test(`names a ${ext} by its first bytes`, () => {
      const file = join(scratch, `sniff-${ext.slice(1)}`);
      writeFileSync(file, Buffer.from([...bytes, ...Buffer.alloc(16)]));
      assert.equal(extensionOf(file), ext);
    });
  }
});

describe("matchScenes", () => {
  // Agent batches come back in any order with the prompts reworded, and a long shared style paragraph used to drown
  // the words that tell scenes apart (2026-11-07).
  const style = "Flat vector illustration, soft pastel palette, thick clean outlines, gentle paper grain texture, centred composition";
  const scenes = [
    `A red fox curled asleep under a pine tree in deep snow. ${style}`,
    `A lighthouse keeper climbing spiral stairs with a lantern. ${style}`,
    `Two otters holding hands while floating down a river. ${style}`,
    `A baker pulling a tray of croissants from a brick oven. ${style}`,
  ];
  const prompts = [
    "Otters drift down a calm river holding paws, flat vector illustration, pastel palette",
    "A sleepy red fox curled beneath a snowy pine tree, flat vector illustration",
    "Baker lifts a tray of golden croissants out of a brick oven, pastel colours",
    "Keeper of a lighthouse climbs spiral stairs holding a lantern, clean outlines",
  ];
  test("matches every reworded picture to its scene", () => {
    assert.deepEqual(matchScenes(scenes, prompts), [[1], [3], [0], [2]]);
  });
  test("leaves a scene empty when no picture fits it", () => {
    const out = matchScenes(scenes, prompts.slice(1));
    assert.deepEqual(out[2], []);
    assert.deepEqual(out[0], [0]);
  });
});

describe("alignText (caption corrections)", () => {
  const heard = [
    ["Pym", 10.3, 10.6],
    ["found", 10.62, 10.9],
    ["the", 10.92, 11.0],
    ["key", 11.02, 11.4],
    ["youriced", 12.0, 12.6],
    ["latte", 12.62, 13.0],
  ].map(([text, start, end]) => ({ text, start, end }));
  const out = alignText(heard, "Pim found the key\nyour iced latte");
  test("a corrected word takes the misheard word's time", () => {
    assert.equal(out[0].text, "Pim");
    assert.equal(out[0].start, 10.3);
  });
  test("a word split in two shares the heard word's time", () => {
    assert.deepEqual(
      out.slice(4, 6).map((w) => [w.text, w.start, w.end]),
      [
        ["your", 12, 12.3],
        ["iced", 12.3, 12.6],
      ],
    );
  });
  test("a typed line break starts a new caption", () => {
    assert.equal(out[4].br, true);
    assert.equal(out.filter((w) => w.br).length, 1);
  });
});

describe("generate refuses impossible requests before queueing anything", () => {
  const core = new LocalCore();
  const refuse = (scenes, message) => assert.rejects(core.generate({ project: "unit", scenes }), message);
  test("video in an image-only shape", () => refuse([{ type: "video", prompt: "a", aspect_ratio: "21:9" }], /video comes only in 16:9 or 9:16/));
  test("a new shape with a model that cannot draw it", () =>
    refuse([{ type: "image", prompt: "a", aspect_ratio: "4:5", model: "Nano Banana Pro" }], /come only from Nano Banana 3/));
  test("chain_previous on the first scene", () => refuse([{ type: "video", prompt: "a", chain_previous: true }], /chain_previous needs a preceding video scene/));
  test("an unknown technique", () => refuse([{ type: "image", prompt: "a", technique: "no-such-thing" }], /Unknown technique/));
});

describe("credit cap", () => {
  // A cap given once for the whole call was dropped as an unknown key, so "quote only" test clips were charged.
  test("a call-level max_credits survives validation", () => {
    const args = z.object(shapes.generate).parse({ project: "p", max_credits: 0, scenes: [{ type: "video", prompt: "a" }] });
    assert.equal(args.max_credits, 0);
    assert.equal(args.scenes[0].max_credits, undefined);
  });
});

describe("Google speech limits", async () => {
  const { perMinuteWait } = await import("../dist/gemini.js");
  test("a per-minute 429 waits as long as Google asks", () => {
    const e = { message: "Quota exceeded. Please retry in 21.5s.", details: [{ violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] }, { retryDelay: "21s" }] };
    assert.equal(perMinuteWait(e), 22);
  });
  test("a daily 429 does not wait", () => {
    const e = { message: "Quota exceeded.", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }, { retryDelay: "3s" }] };
    assert.equal(perMinuteWait(e), undefined);
  });
});

describe("multi-session token persistence and owner failover", async () => {
  const { TOKEN_FILE, loadOrCreateToken, readDiskToken, startServerInstance, tokenFileForPort } = await import("../dist/server.js");
  const { RemoteCore, isConnectionRefused } = await import("../dist/remote.js");

  test("reuses the existing local token and isolates non-default ports", () => {
    const first = loadOrCreateToken();
    const second = loadOrCreateToken();
    assert.equal(first, second);
    assert.match(first, /^[0-9a-f]{48}$/);
    assert.equal(readDiskToken(), first);

    const otherPortToken = loadOrCreateToken(18787);
    assert.notEqual(tokenFileForPort(18787), TOKEN_FILE);
    assert.equal(readDiskToken(), first);
    assert.equal(readDiskToken(18787), otherPortToken);

    const rotated = "a".repeat(48);
    writeFileSync(TOKEN_FILE, rotated, { mode: 0o600 });
    assert.equal(loadOrCreateToken(), rotated);
  });

  test("isConnectionRefused matches ECONNREFUSED only, never mid-flight drops", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8787"), { code: "ECONNREFUSED" });
    const wrapped = new TypeError("fetch failed", { cause: new AggregateError([refused], "connect failed") });
    const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    assert.equal(isConnectionRefused(refused), true);
    assert.equal(isConnectionRefused(wrapped), true);
    assert.equal(isConnectionRefused(reset), false);
  });

  test("a client follows token updates and takes over cleanly when the first owner exits", async () => {
    const owner1 = await startServerInstance(new LocalCore(), 0);
    assert.equal(owner1.role, "owner");
    const port = owner1.port;

    const clientB = new RemoteCore(new LocalCore(), port);
    const siblingCheck = await startServerInstance(new LocalCore(), port);
    assert.equal(siblingCheck.role, "client");

    try {
      const list1 = await clientB.techniques({});
      assert.ok(Array.isArray(list1) && list1.length > 0);

      // Capture the initial Studio token before rotation, then rotate the disk token: both MCP clients (new token)
      // and already-open Studio tabs (initial token) continue working without 401s.
      const studioHtml1 = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const studioMatch1 = studioHtml1.match(/\bTOKEN\s*=\s*"([0-9a-f]{32,})"/i);
      assert.ok(studioMatch1);
      const initialStudioToken = studioMatch1[1];

      writeFileSync(tokenFileForPort(port), "b".repeat(48), { mode: 0o600 });
      const list2 = await clientB.techniques({});
      assert.equal(list2.length, list1.length);

      const studioStillAuthed = await fetch(`http://127.0.0.1:${port}/api/techniques`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-flow-token": initialStudioToken },
        body: "{}",
      });
      assert.equal(studioStillAuthed.status, 200);

      // When the original owner exits, clientB takes over the port and serves both itself and a third client.
      await owner1.close();
      const list3 = await clientB.techniques({});
      assert.equal(list3.length, list1.length);

      // An open Studio tab can re-fetch / on the promoted owner and extract the current token via the same regex.
      const studioHtml2 = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const studioMatch2 = studioHtml2.match(/\bTOKEN\s*=\s*"([0-9a-f]{32,})"/i);
      assert.equal(studioMatch2?.[1], "b".repeat(48));

      const clientC = new RemoteCore(undefined, port);
      const list4 = await clientC.techniques({});
      assert.equal(list4.length, list1.length);

      // Waiting on a job ID from the dead owner explicitly reports it as unknown (finished: false) instead of { finished: true, jobs: [] }.
      const lostWait = await clientC.wait({ job_ids: ["deadbeef"], timeout_seconds: 200 });
      assert.equal(lostWait.finished, false);
      assert.deepEqual(lostWait.unknown_job_ids, ["deadbeef"]);
      assert.equal(lostWait.jobs.length, 1);
      assert.equal(lostWait.jobs[0].id, "deadbeef");
      assert.equal(lostWait.jobs[0].status, "unknown");
    } finally {
      await owner1.close();
      await clientB.close();
    }
  });

  test("unscoped wait after owner exit surfaces active jobs even if a prior scoped wait timed out", async () => {
    const stubOwnerCore = Object.assign(new LocalCore(), {
      wait: async () => ({ finished: false, pacing: null, jobs: [{ id: "lost-job-1", status: "running", files: [] }] }),
    });
    const owner1 = await startServerInstance(stubOwnerCore, 0);
    const port = owner1.port;
    const clientB = new RemoteCore(new LocalCore(), port);
    try {
      // A scoped wait times out while lost-job-1 is still running on owner1.
      const timedOut = await clientB.wait({ job_ids: ["lost-job-1"], timeout_seconds: 5 });
      assert.equal(timedOut.finished, false);
      assert.equal(timedOut.jobs[0].status, "running");

      // owner1 exits before the job finishes; a subsequent unscoped wait must still report lost-job-1 as unknown.
      await owner1.close();
      const waitOut = await clientB.wait({ timeout_seconds: 5 });
      assert.equal(waitOut.finished, false);
      assert.deepEqual(waitOut.unknown_job_ids, ["lost-job-1"]);
      assert.equal(waitOut.jobs[0].id, "lost-job-1");
      assert.equal(waitOut.jobs[0].status, "unknown");

      // Once surfaced, subsequent unscoped waits on an idle queue behave normally again.
      const waitAfter = await clientB.wait({ timeout_seconds: 5 });
      assert.equal(waitAfter.finished, true);
      assert.deepEqual(waitAfter.jobs, []);
    } finally {
      await owner1.close();
      await clientB.close();
    }
  });
});
