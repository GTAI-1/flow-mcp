// Queue scheduling check with a fake runner: no Chrome, no Flow. Run after `npm run build`:
//   node scripts/test-queue.mjs
process.env.FLOW_MCP_SUBMIT_GAP_MIN_S = "0.05";
process.env.FLOW_MCP_SUBMIT_GAP_MAX_S = "0.05";
process.env.FLOW_MCP_MAX_INFLIGHT = "3";
const { JobQueue } = await import("../dist/queue.js");
const assert = (ok, msg) => {
  if (!ok) throw new Error("FAIL: " + msg);
  console.log("ok  " + msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const log = [];
let inFlight = 0;
let peak = 0;
let exclusiveOverlap = false;
const renderMs = { a: 400, b: 150, c: 150, d: 150, chained: 100, edit: 100, after: 50, bad: 0 };
const q = new JobQueue(async (job) => {
  const name = job.params.file_stem;
  log.push(`submit ${name}`);
  if (name === "bad") throw new Error("Flow quotes 99 credits");
  if (job.params.edit_asset) {
    if (inFlight) exclusiveOverlap = true;
    await sleep(renderMs.edit);
    if (inFlight) exclusiveOverlap = true;
    log.push(`done ${name}`);
    return [`${name}.mp4`];
  }
  inFlight++;
  peak = Math.max(peak, inFlight);
  return async () => {
    await sleep(renderMs[name]);
    inFlight--;
    log.push(`done ${name}`);
    if (name === "c") throw new Error("Flow failed this generation");
    return [`/out/p/${name}.mp4`];
  };
});
const base = { prompt: "x", type: "video", max_credits: 30, output_dir: "/out/p" };
const t0 = Date.now();
const a = q.add({ ...base, file_stem: "a" });
const chained = q.add({ ...base, file_stem: "chained", chain_from: a.id });
const b = q.add({ ...base, file_stem: "b" });
const c = q.add({ ...base, file_stem: "c" });
const d = q.add({ ...base, file_stem: "d" });
const edit = q.add({ ...base, file_stem: "edit", edit_asset: "clip" });
const after = q.add({ ...base, file_stem: "after", first_frame: "/out/p/edit.mp4" });
const bad = q.add({ ...base, file_stem: "bad" });
while (q.list().some((j) => j.status === "queued" || j.status === "running")) await sleep(20);
const ms = Date.now() - t0;
console.log(log.join(" | "));
const at = (s) => log.indexOf(s);
assert(peak === 3, `at most FLOW_MCP_MAX_INFLIGHT=3 rendering at once (peak ${peak})`);
assert(at("submit b") < at("done a") && at("submit c") < at("done a"), "independent scenes are submitted while the first one renders");
assert(at("submit chained") > at("done a"), "chain_from waits for its source");
assert(at("submit d") > at("submit chained") || at("submit d") > at("done b"), "a fourth generation waits for a free slot");
assert(!exclusiveOverlap && at("submit edit") > Math.max(at("done a"), at("done b"), at("done c"), at("done d"), at("done chained")), "an edit waits for everything rendering and runs alone");
assert(at("submit after") > at("done edit"), "a first_frame naming another job's clip waits for that job");
assert(a.status === "done" && b.status === "done" && chained.status === "done" && d.status === "done" && edit.status === "done" && after.status === "done", "the rest finish done");
assert(c.status === "failed" && /failed this generation/.test(c.error), "a failure in the finish half fails only that job");
assert(bad.status === "failed" && /99 credits/.test(bad.error) && bad.attempts === 1, "a submit error fails the job without a retry");
assert(q.rendering.in_flight === 0 && q.pausedReason === null, "queue is idle afterwards");
assert(ms < 2000, `whole run took ${ms} ms (serial would be > ${Object.values(renderMs).reduce((x, y) => x + y)} ms + gaps)`);

// Cancel while waiting for a slot.
const q2 = new JobQueue(async () => async () => {
  await sleep(200);
  return ["x"];
});
const many = Array.from({ length: 5 }, (_, i) => q2.add({ ...base, file_stem: `m${i}` }));
await sleep(30);
q2.cancel(many[4].id);
while (q2.list().some((j) => j.status === "queued" || j.status === "running")) await sleep(20);
assert(many[4].status === "cancelled" && many.slice(0, 4).every((j) => j.status === "done"), "cancel of a queued job while others render");
console.log("all queue checks passed");
