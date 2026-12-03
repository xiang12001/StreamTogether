// tools/latency_probe.mjs 結果的摘要（docs/reports/latency-final-report.md）。
// 用法：node tools/latency_summary.mjs <結果資料夾> <檔名前綴>... → 依「前綴＋回合標籤」分組，列每回合與中位數（JSON 一行一組）。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [, , dir, ...prefixes] = process.argv;
const median = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const num = (t, re) => { const m = (t || "").match(re); return m ? Number(m[1]) : null; };
const groups = new Map();
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const prefix = prefixes.find((p) => file.startsWith(p));
  if (!prefix) continue;
  const data = JSON.parse(readFileSync(join(dir, file), "utf8"));
  for (const r of data.rounds) {
    const key = `${prefix}${r.label}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ file, ...r });
  }
}
const rows = [];
for (const [key, list] of groups) {
  const ok = list.filter((r) => r.result);
  const f = (sel) => ok.map(sel);
  const vMed = f((r) => r.result.video.median), vMean = f((r) => r.result.video.mean), vP95 = f((r) => r.result.video.p95);
  const aMed = f((r) => r.result.audio.median), aRaw = f((r) => r.result.audio.rawMedian), self = f((r) => r.result.audio.selfMedian);
  const jb = f((r) => r.result.viewer.jitterVideoMs), jba = f((r) => r.result.viewer.jitterAudioMs), enc = f((r) => r.result.host.encodeMs), dec = f((r) => r.result.viewer.decodeMs);
  const test = f((r) => num(r.test?.summary, /平均 (\d+) ms/)), testA = f((r) => num(r.test?.audio, /平均 (\d+) ms/));
  const sizes = [...new Set(f((r) => `${r.result.viewer.size}@${Math.round(r.result.viewer.fps)} ${r.result.viewer.codec?.split("/")[1]}`))].join(" ");
  const drops = f((r) => r.result.viewer.framesDropped).reduce((a, b) => a + (b || 0), 0), freezes = f((r) => r.result.viewer.freezes).reduce((a, b) => a + (b || 0), 0);
  const fmt = (v) => (v === null ? "—" : Math.round(v * 10) / 10);
  rows.push({ key, n: `${ok.length}/${list.length}`, sizes, videoMedian: fmt(median(vMed)), videoMean: fmt(median(vMean)), videoP95: fmt(median(vP95)), perRunMedian: vMed.map(fmt).join("/"),
    audio: fmt(median(aMed)), audioRaw: fmt(median(aRaw)), self: fmt(median(self)), perRunAudio: aMed.map(fmt).join("/"), jbVideo: fmt(median(jb)), jbAudio: fmt(median(jba)), enc: fmt(median(enc)), dec: fmt(median(dec)),
    test: fmt(median(test)), perRunTest: test.map(fmt).join("/"), testAudio: fmt(median(testA)), drops, freezes, errors: list.filter((r) => r.error).map((r) => r.error.slice(0, 80)) });
}
for (const r of rows) console.log(JSON.stringify(r));
