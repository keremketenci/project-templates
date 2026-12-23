// Checks a release (also a draft) before it is published, see README.md:
//   node release-check.mjs <app folder> <work folder> <platform> [<platform> ...]
// Needs the GitHub CLI. The version comes from the app's tauri.conf.json.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";

const [app, work, ...expected] = process.argv.slice(2);
const conf = JSON.parse(fs.readFileSync(path.join(app, "src-tauri/tauri.conf.json"), "utf8"));
const repo = conf.plugins.updater.endpoints[0].match(/github\.com\/([^/]+\/[^/]+)\//)[1];
const tag = `v${conf.version}`;
const folder = path.join(path.resolve(work), `${repo.split("/")[1]}-${tag}`);
fs.mkdirSync(folder, { recursive: true });
const gh = (...args) => execFileSync("gh", args, { encoding: "buffer", maxBuffer: 1 << 30 });
let wrong = 0;
const say = (ok, text) => {
  if (!ok) wrong += 1;
  console.log(`${ok ? "ok   " : "WRONG"} ${text}`);
};

const releases = JSON.parse(gh("api", `repos/${repo}/releases?per_page=100`)).filter((r) => r.tag_name === tag);
say(releases.length === 1, `${releases.length} release for ${tag}${releases[0]?.draft ? " (draft)" : ""}`);
const { assets } = releases[0];
console.log(assets.map((asset) => `        ${asset.name}  ${asset.size}`).join("\n"));

const files = new Map();
const download = (asset) => {
  if (!files.has(asset.id)) {
    files.set(asset.id, gh("api", "-H", "Accept: application/octet-stream", `repos/${repo}/releases/assets/${asset.id}`));
    fs.writeFileSync(path.join(folder, asset.name), files.get(asset.id));
  }
  return files.get(asset.id);
};

// minisign: 2 bytes algorithm, 8 bytes key id, then the key or the signature
const lines = (base64) => Buffer.from(base64, "base64").toString().split("\n");
const publicKey = Buffer.from(lines(conf.plugins.updater.pubkey)[1], "base64");
const key = createPublicKey({
  key: { kty: "OKP", crv: "Ed25519", x: publicKey.subarray(10).toString("base64url") },
  format: "jwk",
});
function signedVersion(content, signatureText) {
  const [, signatureLine, comment, globalLine] = lines(signatureText);
  const signature = Buffer.from(signatureLine, "base64");
  const trusted = comment.replace("trusted comment: ", "").trimEnd();
  if (!signature.subarray(2, 10).equals(publicKey.subarray(2, 10))) return "another key";
  const hashed = signature.subarray(0, 2).toString() === "ED";
  const data = hashed ? createHash("blake2b512").update(content).digest() : content;
  const global = Buffer.concat([signature.subarray(10), Buffer.from(trusted)]);
  if (!verify(null, data, key, signature.subarray(10))) return "wrong signature";
  if (!verify(null, global, key, Buffer.from(globalLine, "base64"))) return "wrong comment";
  return trusted.match(/version:(\S+)/)?.[1] ?? "no version";
}

const latest = JSON.parse(download(assets.find((asset) => asset.name === "latest.json")));
say(latest.version === conf.version, `latest.json is for ${latest.version}`);
const names = Object.keys(latest.platforms);
const missing = expected.filter((name) => !names.includes(name));
say(missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `platforms: ${names.join(", ")}`);
for (const [name, { url, signature }] of Object.entries(latest.platforms)) {
  const asset = assets.find((a) => url.endsWith(`/assets/${a.id}`) || url.endsWith(`/download/${tag}/${a.name}`));
  if (!asset) {
    say(false, `${name}: ${url} is not in this release`);
    continue;
  }
  const version = signedVersion(download(asset), signature);
  say(version === conf.version, `${name}: ${asset.name}, signed for ${version}`);
}
process.exit(wrong ? 1 : 0);
