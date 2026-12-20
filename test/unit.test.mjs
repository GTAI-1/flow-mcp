// Unit tests for the parts of flow-mcp that need no browser: run with `npm test` (it builds first).
// They load the built files in dist/, with the home and output folders pointed at a throwaway place.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const activeConfigPath = process.env.FLOW_MCP_CONFIG ?? join(process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp"), "config.json");
const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-test-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = join(scratch, "out");
after(() => rmSync(scratch, { recursive: true, force: true }));

const {
  BROWSER_LABEL,
  PROFILE_DIR,
  VALID_BROWSERS,
  ensureEnglish,
  getCamoucatLaunchOptions,
  getFlowPage,
  hostOs,
  inEnglish,
  loadBrowserConfig,
  parseBrowserKind,
} = await import("../dist/browser.js");
const { CLASSIC_ASPECTS, IMAGE_ASPECTS, QUOTE_LINK, captureDownload, extensionOf, matchScenes, newestNanoBanana, parseVersionBadge, resolveEditTarget, waitForAspect } = await import("../dist/flow.js");
const { alignText } = await import("../dist/captions.js");
const { LocalCore, shapes } = await import("../dist/core.js");
const { z } = await import("zod");

describe("browser config", () => {
  test("active config specifies an allowed browser", () => {
    const selected = loadBrowserConfig(process.env.FLOW_MCP_BROWSER, activeConfigPath);
    assert.ok(VALID_BROWSERS.includes(selected), `unexpected browser: ${selected}`);
    assert.equal(BROWSER_LABEL, "Camoucat");
    assert.equal(PROFILE_DIR, join(process.env.FLOW_MCP_HOME, "camoucat-profile"));
  });
  test("parseBrowserKind defaults to camoucat when unset or empty", () => {
    assert.equal(parseBrowserKind(undefined), "camoucat");
    assert.equal(parseBrowserKind(""), "camoucat");
    assert.equal(parseBrowserKind("   "), "camoucat");
  });
  test("parseBrowserKind accepts camoucat (case-insensitive)", () => {
    assert.equal(parseBrowserKind("camoucat"), "camoucat");
    assert.equal(parseBrowserKind(" CamouCat "), "camoucat");
  });
  test("parseBrowserKind rejects non-camoucat values", () => {
    assert.throws(() => parseBrowserKind("chrome"), /Allowed values: camoucat/);
    assert.throws(() => parseBrowserKind("camoufox"), /Allowed values: camoucat/);
    assert.throws(() => parseBrowserKind("firefox"), /Allowed values: camoucat/);
    assert.throws(() => parseBrowserKind(123), /expected one of camoucat/);
  });
  test("loadBrowserConfig reads config.json, respects env override, and rejects bad configs", () => {
    const missing = join(scratch, "does-not-exist.json");
    assert.equal(loadBrowserConfig(null, missing), "camoucat");

    const cfg = join(scratch, "browser-config.json");
    writeFileSync(cfg, JSON.stringify({ browser: "camoucat" }));
    assert.equal(loadBrowserConfig(null, cfg), "camoucat");
    assert.equal(loadBrowserConfig("CAMOUCAT", cfg), "camoucat");
    assert.throws(() => loadBrowserConfig("chrome", cfg), /Allowed values: camoucat/);

    writeFileSync(cfg, "{broken");
    assert.throws(() => loadBrowserConfig(null, cfg), /Failed to parse/);
    writeFileSync(cfg, "[]");
    assert.throws(() => loadBrowserConfig(null, cfg), /expected a JSON object/);
    writeFileSync(cfg, JSON.stringify({ browser: "chrome" }));
    assert.throws(() => loadBrowserConfig(null, cfg), /Allowed values: camoucat/);
  });
});

describe("hostOs and getCamoucatLaunchOptions", () => {
  test("maps Node platforms to Camoucat os names", () => {
    assert.equal(hostOs("win32"), "windows");
    assert.equal(hostOs("darwin"), "macos");
    assert.equal(hostOs("linux"), "linux");
  });
  test("builds persistent launch options for the Flow window", () => {
    const opts = getCamoucatLaunchOptions("/tmp/profile", { headless: false, executablePath: "/bin/camoucat", platform: "darwin" });
    assert.equal(opts.persistent_context, true);
    assert.equal(opts.user_data_dir, "/tmp/profile");
    assert.equal(opts.headless, false);
    assert.equal(opts.acceptDownloads, true);
    assert.equal(opts.enable_cache, true);
    assert.equal(opts.os, "macos");
    assert.equal(opts.executable_path, "/bin/camoucat");
    assert.equal(opts.firefox_user_prefs["widget.windows.window_occlusion_tracking.enabled"], false);
  });
  test("builds non-persistent headless options for caption rendering", () => {
    const opts = getCamoucatLaunchOptions(undefined, { headless: true, platform: "linux" });
    assert.equal(opts.headless, true);
    assert.equal(opts.os, "linux");
    assert.equal("persistent_context" in opts, false);
    assert.equal("user_data_dir" in opts, false);
  });
});

describe("inEnglish", () => {
  test("adds hl=en and keeps the rest of the address", () => {
    assert.equal(inEnglish("https://flow.google.com/project/abc?x=1"), "https://flow.google.com/project/abc?x=1&hl=en");
  });
  test("replaces another language", () => {
    assert.equal(inEnglish("https://flow.google.com/?hl=es"), "https://flow.google.com/?hl=en");
  });
});

describe("ensureEnglish", () => {
  const mockPage = (initialUrl, langs) => {
    let url = initialUrl;
    let i = 0;
    const gotos = [];
    return {
      gotos,
      url: () => url,
      evaluate: async () => langs[Math.min(i++, langs.length - 1)],
      goto: async (next) => {
        gotos.push(next);
        url = next;
      },
      waitForFunction: async () => true,
    };
  };
  test("leaves non-Flow sign-in pages untouched", async () => {
    const page = mockPage("https://accounts.google.com/signin", ["ru"]);
    await ensureEnglish(page);
    assert.deepEqual(page.gotos, []);
  });
  test("does not reload when already English", async () => {
    const page = mockPage("https://flow.google.com/project/1", ["en-US"]);
    await ensureEnglish(page);
    assert.deepEqual(page.gotos, []);
  });
  test("reloads with hl=en when showing another language", async () => {
    const page = mockPage("https://flow.google.com/project/1", ["ru", "en"]);
    await ensureEnglish(page);
    assert.deepEqual(page.gotos, ["https://flow.google.com/project/1?hl=en"]);
  });
  test("throws a clear Camoucat message if Flow stays non-English", async () => {
    const page = mockPage("https://flow.google.com/project/1", ["es", "es"]);
    await assert.rejects(() => ensureEnglish(page), /Flow Camoucat window/);
  });
});

describe("getFlowPage", () => {
  const fakePage = (initialUrl) => {
    let url = initialUrl;
    const gotos = [];
    return {
      gotos,
      url: () => url,
      evaluate: async () => "en",
      goto: async (next) => {
        gotos.push(next);
        url = next;
      },
      waitForFunction: async () => true,
    };
  };
  test("reuses an existing Flow tab", async () => {
    const existing = fakePage("https://flow.google.com/project/abc");
    const ctx = { pages: () => [existing], newPage: async () => assert.fail("should not open a new tab") };
    assert.equal(await getFlowPage(ctx), existing);
  });
  test("reuses an initial about:blank tab instead of creating a spare tab", async () => {
    const blank = fakePage("about:blank");
    const ctx = { pages: () => [blank], newPage: async () => assert.fail("should reuse about:blank") };
    const page = await getFlowPage(ctx);
    assert.equal(page, blank);
    assert.deepEqual(blank.gotos, ["https://flow.google.com/?hl=en"]);
  });
  test("opens a new tab when no Flow or about:blank tab exists", async () => {
    const other = fakePage("https://example.com/");
    const fresh = fakePage("about:blank");
    let opened = 0;
    const ctx = {
      pages: () => [other],
      newPage: async () => {
        opened++;
        return fresh;
      },
    };
    const page = await getFlowPage(ctx);
    assert.equal(opened, 1);
    assert.equal(page, fresh);
    assert.deepEqual(fresh.gotos, ["https://flow.google.com/?hl=en"]);
  });
  test("honors FLOW_MCP_TAB filter", async () => {
    const prev = process.env.FLOW_MCP_TAB;
    process.env.FLOW_MCP_TAB = "proj-2";
    try {
      const p1 = fakePage("https://flow.google.com/project/proj-1");
      const p2 = fakePage("https://flow.google.com/project/proj-2");
      assert.equal(await getFlowPage({ pages: () => [p1, p2] }), p2);
      await assert.rejects(() => getFlowPage({ pages: () => [p1] }), /FLOW_MCP_TAB/);
    } finally {
      if (prev === undefined) delete process.env.FLOW_MCP_TAB;
      else process.env.FLOW_MCP_TAB = prev;
    }
  });
});

describe("parseVersionBadge and resolveEditTarget (flow_edit)", () => {
  test("extracts version number from Flow tile badge", () => {
    assert.equal(parseVersionBadge("play_circle V3"), 3);
    assert.equal(parseVersionBadge("V12"), 12);
    assert.equal(parseVersionBadge("play_circle"), undefined);
    assert.equal(parseVersionBadge(null), undefined);
  });
  test("prefers a new tile when Flow created one", () => {
    assert.deepEqual(
      resolveEditTarget({ freshIds: ["new-1"], sourceName: "clip", beforeVersion: 1, afterVersion: 1 }),
      { kind: "new", id: "new-1" },
    );
  });
  test("detects in-place edit when version badge bumps (including V1 unbadged -> V2)", () => {
    assert.deepEqual(
      resolveEditTarget({ freshIds: [], sourceName: "clip", beforeVersion: undefined, afterVersion: 2 }),
      { kind: "updated", name: "clip" },
    );
    assert.deepEqual(
      resolveEditTarget({ freshIds: [], sourceName: "clip", beforeVersion: 2, afterVersion: 3 }),
      { kind: "updated", name: "clip" },
    );
  });
  test("detects in-place edit when thumbnail src changes", () => {
    assert.deepEqual(
      resolveEditTarget({ freshIds: [], sourceName: "clip", beforeSrc: "https://a/1", afterSrc: "https://a/2" }),
      { kind: "updated", name: "clip" },
    );
  });
  test("returns null while neither a new tile nor an updated version exists", () => {
    assert.equal(
      resolveEditTarget({ freshIds: [], sourceName: "clip", beforeVersion: 2, afterVersion: 2, beforeSrc: "https://a/1", afterSrc: "https://a/1" }),
      null,
    );
  });
});

describe("waitForAspect (pickAspect polling)", () => {
  test("returns immediately when aspect already matches", async () => {
    let calls = 0;
    const got = await waitForAspect(async () => (++calls, "16:9"), "16:9", 500, 10);
    assert.equal(got, "16:9");
    assert.equal(calls, 1);
  });
  test("polls until aria-label updates asynchronously", async () => {
    const seq = ["1:1", "1:1", "16:9"];
    let i = 0;
    const got = await waitForAspect(async () => seq[Math.min(i++, seq.length - 1)], "16:9", 500, 10);
    assert.equal(got, "16:9");
    assert.equal(i, 3);
  });
  test("returns the last observed value on timeout", async () => {
    const got = await waitForAspect(async () => "1:1", "16:9", 35, 10);
    assert.equal(got, "1:1");
  });
});

describe("captureDownload", () => {
  const dlDir = join(scratch, "downloads");
  test("saves the downloaded artifact into downloadDir and cleans up listener", async () => {
    const page = new EventEmitter();
    const file = await captureDownload(
      page,
      2000,
      async () => {
        page.emit("download", {
          saveAs: async (dest) => writeFileSync(dest, "hello-camoucat"),
        });
      },
      dlDir,
    );
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file, "utf8"), "hello-camoucat");
    assert.equal(page.listenerCount("download"), 0);
  });
  test("cleans up listener immediately if trigger throws", async () => {
    const page = new EventEmitter();
    await assert.rejects(
      () =>
        captureDownload(
          page,
          5000,
          async () => {
            throw new Error("button missing");
          },
          dlDir,
        ),
      /button missing/,
    );
    assert.equal(page.listenerCount("download"), 0);
  });
  test("rejects and removes listener on timeout", async () => {
    const page = new EventEmitter();
    await assert.rejects(() => captureDownload(page, 40, async () => {}, dlDir), /no file arrived before timeout/);
    assert.equal(page.listenerCount("download"), 0);
  });
  test("propagates saveAs errors and leaves no listener", async () => {
    const page = new EventEmitter();
    await assert.rejects(
      () =>
        captureDownload(
          page,
          2000,
          async () => {
            page.emit("download", {
              saveAs: async () => {
                throw new Error("disk full");
              },
            });
          },
          dlDir,
        ),
      /disk full/,
    );
    assert.equal(page.listenerCount("download"), 0);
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
