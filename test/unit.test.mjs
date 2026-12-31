// Unit tests for the parts of flow-mcp that need no browser: run with `npm test` (it builds first).
// They load the built files in dist/, with the home and output folders pointed at a throwaway place.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-test-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = join(scratch, "out");
process.env.FLOW_MCP_PORT = "8797";
after(() => rmSync(scratch, { recursive: true, force: true }));

const { inEnglish } = await import("../dist/chrome.js");
const { AGENT_SWITCH, CLASSIC_ASPECTS, IMAGE_ASPECTS, QUOTE_LINK, extensionOf, isAnnounced, matchScenes, newestNanoBanana, pickFresh } = await import("../dist/flow.js");
const { alignText } = await import("../dist/captions.js");
const { LocalCore, editPrompt, editSource, projectDir, shapes } = await import("../dist/core.js");
const { byteRange } = await import("../dist/server.js");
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

describe("Flow's agent switch", () => {
  test("every name it has had, in any case", () => {
    for (const name of ["Agent", "Flow Agent", "Flow agent"]) assert.match(name, AGENT_SWITCH);
  });
  test("not the other agent buttons", () => {
    for (const name of ["Agent settings", "Agent instructions", "Flow Agent settings"]) assert.doesNotMatch(name, AGENT_SWITCH);
  });
});

describe("files in ~/Downloads", () => {
  test("a name Flow's Chrome announced is ours, also when Chrome numbered it", () => {
    assert.ok(isAnnounced("Paper boat.mp4", ["Paper boat.mp4"]));
    assert.ok(isAnnounced("Paper boat (2).mp4", ["Paper boat.mp4"]));
    assert.ok(isAnnounced("Take (1).mp4", ["Take (1).mp4"]));
  });
  test("anything else belongs to the user", () => {
    assert.ok(!isAnnounced("invoice.pdf", ["Paper boat.mp4"]));
    assert.ok(!isAnnounced("holiday.jpg", []));
    assert.ok(!isAnnounced("Paper boat.pdf", ["Paper boat.mp4"]));
  });
});

describe("project names", () => {
  test("a project is a folder inside the films folder", () => {
    assert.equal(projectDir("The Last Slice"), join(scratch, "out", "The_Last_Slice"));
    assert.equal(projectDir("../../etc"), join(scratch, "out", ".._.._etc"));
  });
  test("names that would leave it are refused", () => {
    for (const name of ["..", ".", "...", ""]) assert.throws(() => projectDir(name), /can't be a project name/);
  });
});

describe("the panel's video requests", () => {
  test("byteRange", () => {
    assert.deepEqual(byteRange("bytes=0-99", 1000), { start: 0, end: 99 });
    assert.deepEqual(byteRange("bytes=900-", 1000), { start: 900, end: 999 });
    assert.deepEqual(byteRange("bytes=0-5000", 1000), { start: 0, end: 999 });
    assert.deepEqual(byteRange("bytes=-100", 1000), { start: 900, end: 999 });
    for (const bad of ["bytes=500-100", "bytes=1000-", "bytes=-0"]) assert.equal(byteRange(bad, 1000), null, bad);
    for (const none of [undefined, "bytes=-", "bytes=a-b", "items=0-1"]) assert.equal(byteRange(none, 1000), undefined, String(none));
  });
  test("a bad range, a folder and a missing file get an answer and leave the server running", async () => {
    const dir = join(scratch, "out", "clips");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.mp4"), Buffer.alloc(1000, 7));
    // In a process of its own: what is being tested is that the process survives.
    const code = `const { startServer } = await import(${JSON.stringify(new URL("../dist/server.js", import.meta.url).href)}); console.log(await startServer({}));`;
    const server = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    after(() => server.kill());
    const [role] = await once(server.stdout, "data");
    assert.equal(String(role).trim(), "owner");
    const token = readFileSync(join(scratch, "home", "token"), "utf8");
    const get = (path, range) =>
      fetch(`http://127.0.0.1:8797/media?token=${token}&path=${encodeURIComponent(path)}`, { headers: range ? { range } : {} });
    const bad = await get(join(dir, "a.mp4"), "bytes=500-100");
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get("content-range"), "bytes */1000");
    assert.equal((await get(dir)).status, 404);
    assert.equal((await get(join(dir, "none.mp4"))).status, 404);
    const part = await get(join(dir, "a.mp4"), "bytes=0-99");
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.equal((await (await get(join(dir, "a.mp4"))).arrayBuffer()).byteLength, 1000);
    assert.equal(server.exitCode, null);
  });
});

describe("the panel's API door", () => {
  test("only real methods are callable, and no other page may frame the panel", async () => {
    // Its own home and port, so it cannot disturb the server the test above keeps running.
    const home = join(scratch, "door-home");
    const code = `const { startServer } = await import(${JSON.stringify(new URL("../dist/server.js", import.meta.url).href)});
      console.log(await startServer({ outputs: async () => ({ root: "stub", projects: [] }) }));`;
    const server = spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, FLOW_MCP_HOME: home, FLOW_MCP_PORT: "8798" },
    });
    after(() => server.kill());
    const [role] = await once(server.stdout, "data");
    assert.equal(String(role).trim(), "owner");
    const token = readFileSync(join(home, "token"), "utf8");

    // The panel holds the token and its buttons spend credits, so a site the user visits must not be able to frame
    // it and have their clicks land here.
    const page = await fetch("http://127.0.0.1:8798/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.match(await page.text(), /<!doctype html>/i);

    const post = (method) => fetch(`http://127.0.0.1:8798/api/${method}`, { method: "POST", headers: { "x-flow-token": token }, body: "{}" });
    // Every object is lent these by Object.prototype; none of them is an API method. Taking the name straight off
    // the core object used to call them.
    for (const borrowed of ["constructor", "valueOf", "toString", "hasOwnProperty", "__proto__", "isPrototypeOf"]) {
      assert.equal((await post(borrowed)).status, 404, borrowed);
    }
    assert.deepEqual(await (await post("outputs")).json(), { root: "stub", projects: [] });
    assert.equal(server.exitCode, null);
  });
});

describe("new tiles in the grid", () => {
  const video = (title, busy = false) => ({ id: `title:${title}`, kind: "video", label: title, busy });
  const image = (id) => ({ id, kind: "image", label: id, busy: false });
  test("a new clip on top", () => {
    assert.deepEqual(pickFresh([video("New"), video("A"), image("i1")], ["title:A", "i1"], "video"), ["title:New"]);
  });
  test("a new clip that carries a title already in the grid", () => {
    assert.deepEqual(pickFresh([video("A"), image("i1"), video("A")], ["i1", "title:A"], "video"), ["title:A"]);
    assert.deepEqual(pickFresh([video("A"), video("A"), image("i1")], ["title:A", "i1"], "video"), ["title:A"]);
    assert.deepEqual(pickFresh([video("A"), video("A"), video("A"), video("A")], ["title:A", "title:A", "title:A"], "video"), ["title:A"]);
  });
  test("the same when the last tile fell out of the page", () => {
    assert.deepEqual(pickFresh([video("A"), video("A"), image("i1"), image("i2")], ["title:A", "i1", "i2", "title:A"], "video"), ["title:A"]);
  });
  test("two takes with one title", () => {
    assert.deepEqual(pickFresh([video("T"), video("T"), image("i1")], ["i1"], "video"), ["title:T", "title:T"]);
  });
  test("still rendering, an upload, the wrong kind, or nothing new", () => {
    const before = ["title:A", "i1", "i2"];
    const old = [video("A"), image("i1"), image("i2")];
    assert.deepEqual(pickFresh([video("A", true), ...old], before, "video"), []);
    assert.deepEqual(pickFresh([{ ...video("fm-1-ref1.jpg") }, ...old], before, "video"), []);
    assert.deepEqual(pickFresh([image("i9"), ...old], before, "video"), []);
    assert.deepEqual(pickFresh(old, before, "video"), []);
  });
});

describe("flow_edit", () => {
  const core = new LocalCore();
  const edit = (args) => core.edit(z.object(shapes.edit).parse({ project: "P", ...args }));
  test("needs one source and something to change", async () => {
    await assert.rejects(edit({ prompt: "snow" }), /either `video`/);
    await assert.rejects(edit({ prompt: "snow", asset: "A", video: "/x.mp4" }), /either `video`/);
    await assert.rejects(edit({ asset: "A" }), /what to change/);
    await assert.rejects(edit({ asset: "A", prompt: "snow", from: 1 }), /only work with `video`/);
    await assert.rejects(edit({ asset: "A", background: "/no/such.jpg" }), /File not found/);
    await assert.rejects(edit({ video: "/no/such.mp4", prompt: "snow" }), /File not found/);
  });
  test("a file type Flow does not take", async () => {
    const file = join(scratch, "a.webm");
    writeFileSync(file, "x");
    await assert.rejects(editSource(file), /not .webm/);
  });
  test("spending is capped unless the caller says otherwise", () => {
    assert.equal(z.object(shapes.edit).parse({ project: "P", asset: "A", prompt: "snow", acknowledge_cost: true }).max_credits, 25);
  });
  test("the wording", () => {
    assert.match(editPrompt({ background: "/b.jpg" }), /^Replace the entire background .* first reference image.*Do not add subtitles/);
    assert.equal(editPrompt({ prompt: "Make it snow" }), "Make it snow. Do not add subtitles, captions or any other text.");
    assert.equal(editPrompt({ prompt: "Change the sign to OPEN" }), "Change the sign to OPEN.");
  });
});
