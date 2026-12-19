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

const { accountOf, flowUrl, inEnglish, parseFlowLink, projectRoot } = await import("../dist/chrome.js");
const { CLASSIC_ASPECTS, IMAGE_ASPECTS, QUOTE_LINK, extensionOf, matchScenes, newestNanoBanana, pickAccount } = await import("../dist/flow.js");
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

describe("Flow links and Google accounts (/u/<n>)", () => {
  const id = "0f8e2c4a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
  test("reads the account and project from a user link", () => {
    assert.deepEqual(parseFlowLink(`https://flow.google.com/u/2/project/${id}`), { account: 2, projectId: id, path: `/project/${id}` });
  });
  test("a link without /u/<n> names no account", () => {
    const l = parseFlowLink(`https://flow.google.com/project/${id}/edit/abc`);
    assert.equal(l.account, undefined);
    assert.equal(l.projectId, id);
    assert.equal(l.path, `/project/${id}/edit/abc`);
  });
  test("?authuser=<n> counts as /u/<n>", () => {
    assert.equal(parseFlowLink(`https://flow.google.com/project/${id}?authuser=3`).account, 3);
  });
  test("old labs.google links, with a language and an account", () => {
    assert.deepEqual(parseFlowLink(`https://labs.google/fx/es/u/1/tools/flow/project/${id}`), { account: 1, projectId: id, path: `/project/${id}` });
    assert.equal(parseFlowLink(`labs.google/fx/tools/flow/project/${id}`).projectId, id);
  });
  test("a bare project id, and no https://", () => {
    assert.equal(parseFlowLink(id.toUpperCase()).projectId, id);
    assert.equal(parseFlowLink(`flow.google.com/u/1/project/${id}`).account, 1);
  });
  test("refuses links to other sites", () => {
    assert.throws(() => parseFlowLink("https://example.com/u/1/project/x"), /not a Flow link/);
  });
  test("flowUrl puts the account back in", () => {
    assert.equal(flowUrl(`/project/${id}`, 1), `https://flow.google.com/u/1/project/${id}`);
    assert.equal(flowUrl("/", undefined), "https://flow.google.com/");
  });
  test("projectRoot keeps the host and /u/<n> of any address inside a project", () => {
    assert.equal(projectRoot(`https://flow.google.com/u/1/project/${id}/edit/abc?hl=en`), `https://flow.google.com/u/1/project/${id}`);
    assert.equal(projectRoot(`https://flow.google.com/project/${id}`), `https://flow.google.com/project/${id}`);
    assert.equal(projectRoot("https://flow.google.com/"), undefined);
  });
  test("accountOf never throws", () => {
    assert.equal(accountOf("not a url at all"), undefined);
  });
  const accounts = [
    { index: 0, email: "first@example.com", name: "First Person", signed_in: true },
    { index: 1, email: "second@example.com", name: "Second Person", signed_in: true },
    { index: null, email: "gone@example.com", name: "Gone", signed_in: false },
  ];
  test("pickAccount takes a number, /u/<n>, an email or a name", () => {
    assert.equal(pickAccount(1, accounts), 1);
    assert.equal(pickAccount("u/1", accounts), 1);
    assert.equal(pickAccount("SECOND@example.com", accounts), 1);
    assert.equal(pickAccount("First Person", accounts), 0);
  });
  test("pickAccount refuses signed-out, unknown and ambiguous accounts", () => {
    assert.throws(() => pickAccount(5, accounts), /No signed-in Google account at \/u\/5\//);
    assert.throws(() => pickAccount("gone@example.com", accounts), /signed out/);
    assert.throws(() => pickAccount("nobody@example.com", accounts), /No Google account matching/);
    assert.throws(() => pickAccount("person", accounts), /more than one account/);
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
