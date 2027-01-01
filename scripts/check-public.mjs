// Scan the entire index (including binary blobs and symlink targets). Report rule names only.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
const entries = git("ls-files", "--stage", "-z").toString().split("\0").filter(Boolean);
if (!entries.length) throw new Error("Empty index");
const blocked = /(^|\/)(?:refs|node_modules|dist(?:-demo)?|DerivedData|xcuserdata|local-theme|[^/]*-assets|\.env(?:\..*)?|LocalSigning\.xcconfig|\.vpad)(\/|$)|^(?:STATE\.md|docs\/(?:briefs|tasks)\/)|\.(?:pem|p8|p12|mobileprovision|ipa|log|sqlite|webp|onnx|jsonl)$/i;
const rules = [
  ["home path", /\/(?:Users|home)\/[\w.-]+\//],
  ["personal domain", /\b[\w.-]+\.xyz\b/i],
  ["local email", /[\w.+-]+@[\w.-]+\.local\b/i],
  ["device identifier", /\b[0-9a-f]{8}-[0-9a-f]{16}\b/i],
  ["signing team", /\bDEVELOPMENT_TEAM\s*=\s*"?[A-Z0-9]{10}\b/],
  ["key material", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ["access token", /\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|xox[baprs]-)[\w-]{20,}|\bAKIA[A-Z0-9]{16}\b/],
  ["literal credential", /\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\b["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i],
  ["pairing URL", /[#&]key=[\w+/%=-]{32,}/],
];
let hits = 0;
function reject(rule) {
  console.error("Public file check failed — " + rule);
  hits++;
}
for (const entry of entries) {
  const [mode, hash, stage] = entry.slice(0, entry.indexOf("\t")).split(" ");
  const file = entry.slice(entry.indexOf("\t") + 1);
  if (blocked.test(file) || stage !== "0" || !["100644", "100755", "120000"].includes(mode)) {
    reject("forbidden path or mode");
    continue;
  }
  const data = git("cat-file", "blob", hash);
  const body = data.toString("utf8");
  if (mode === "120000" && (file !== "apps/ios/ios/App/CapApp-SPM/symlinks/capacitor-ios" ||
      body !== "../../../../node_modules/@capacitor/ios")) reject("unexpected symlink");
  if (data.includes(0) && !file.endsWith(".png")) reject("unexpected binary");
  const text = file + "\n" + body;
  for (const [rule, pattern] of rules) if (pattern.test(text)) reject(rule);
  for (const [ip] of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    // Permit loopback, unspecified, private and documentation networks used by tests.
    if (!/^(?:0\.0\.0\.0$|127\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(ip)) reject("public IPv4");
  }
}
console.log("Scanned %d indexed files, %d findings", entries.length, hits);
if (hits) process.exitCode = 1;
