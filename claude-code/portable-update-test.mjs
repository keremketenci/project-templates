// Real test of the portable update on Windows, see README.md:
//   node portable-update-test.mjs <app folder> <work folder> [--skip-build] [--only <name>] [--published]
// Builds an old and a new version with a throwaway key and a local server, runs the old one in
// temporary folders, clicks "Install and restart" in its window and looks at what is on disk.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import path from "node:path";

const [appArg, workArg, ...options] = process.argv.slice(2);
const app = path.resolve(appArg);
const only = options.includes("--only") ? options[options.indexOf("--only") + 1] : null;
const conf = JSON.parse(fs.readFileSync(path.join(app, "src-tauri/tauri.conf.json"), "utf8"));
const crate = fs.readFileSync(path.join(app, "src-tauri/Cargo.toml"), "utf8").match(/^name = "(.*)"/m)[1];
const locale = (name) => JSON.parse(fs.readFileSync(path.join(app, `src/i18n/locales/${name}.json`), "utf8")).appUpdate;
const texts = [locale("en"), locale("tr")];
const isScriptRunner = crate === "script-runner";
// Real key and address instead of the local server: updates to the newest published release
const published = options.includes("--published");
const work = path.join(path.resolve(workArg), crate, published ? "published" : "");
const target = path.join(path.resolve(workArg), crate, "target");
fs.mkdirSync(work, { recursive: true });

const OLD = "0.0.1";
const NEW = conf.version;
const IDENTIFIER = `com.keremketenci.portableupdatetest.${crate.replaceAll("-", "")}`;
// Fixed per app, because the address is built into the test program
const port = 8000 + ([...crate].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 1000);
const debugPort = port + 1000;
// The apps only accept an address like the one of a GitHub release
const LATEST_JSON = "/releases/latest/download/latest.json";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// ---------------------------------------------------------------- build

const run = (command, args, env = {}) =>
  execFileSync(command, args, { cwd: app, env: { ...process.env, ...env }, stdio: "pipe", shell: command === "npx" });

function build() {
  for (const key of published ? [] : ["test", "other"]) {
    if (!fs.existsSync(path.join(work, `${key}.key`))) {
      run("npx", ["tauri", "signer", "generate", "--ci", "-w", `"${path.join(work, `${key}.key`)}"`]);
    }
  }
  for (const [name, version] of published ? [["old", OLD]] : [["old", OLD], ["new", NEW]]) {
    const config = {
      version,
      identifier: IDENTIFIER, // an installed copy keeps its data folder below this name
      app: { windows: conf.app.windows.map((window) => ({ ...window, focus: false })) },
      plugins: {
        updater: {
          pubkey: published ? "" : fs.readFileSync(path.join(work, "test.key.pub"), "utf8").trim(),
          endpoints: [`http://127.0.0.1:${port}${LATEST_JSON}`],
          dangerousInsecureTransportProtocol: true,
        },
      },
    };
    if (published) {
      delete config.identifier;
      delete config.plugins;
    }
    // The window is the same in both versions
    if (name === "new") config.build = { beforeBuildCommand: "" };
    const file = path.join(work, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(config));
    run("npx", ["tauri", "build", "--no-bundle", "--config", `"${file}"`, "--", "-j", "8"], {
      CARGO_TARGET_DIR: target,
      // Same code, only built faster
      CARGO_PROFILE_RELEASE_LTO: "false",
      CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
      CARGO_PROFILE_RELEASE_OPT_LEVEL: "1",
    });
    fs.copyFileSync(path.join(target, "release", `${crate}.exe`), path.join(work, `${name}.exe`));
  }
  if (published) return;

  // Packed like in the release workflow
  const folder = path.join(work, "zip");
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  fs.copyFileSync(path.join(work, "new.exe"), path.join(folder, `${conf.productName}.exe`));
  fs.copyFileSync(path.join(app, "packaging/portable.txt"), path.join(folder, "portable.txt"));
  run("pwsh", ["-NoProfile", "-Command", `Compress-Archive -Force -Path '${folder}/*' -DestinationPath '${work}/new.zip'`]);

  // Stands in for setup.exe and writes down how it was started
  const source = path.join(work, "setup.rs");
  fs.writeFileSync(source, `fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::fs::write(std::env::var("UPDATE_TEST_LOG").unwrap(), args.join(" ")).unwrap();
}`);
  run("rustc", ["-o", path.join(work, "setup.exe"), source]);
}

/** Takes the exe out of the portable zip of the published release, to compare with it. */
function downloadPublished() {
  const folder = path.join(work, "release");
  fs.rmSync(folder, { recursive: true, force: true });
  run("gh", ["release", "download", `v${NEW}`, "--pattern", "*-portable.zip", "--dir", folder]);
  const zip = path.join(folder, fs.readdirSync(folder)[0]);
  run("pwsh", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${folder}'`]);
  fs.copyFileSync(path.join(folder, `${conf.productName}.exe`), path.join(work, "new.exe"));
}

/** Signature of a file, made for a version. */
function sign(file, version, key = "test") {
  run("npx", ["tauri", "signer", "sign", "--app-version", version, "-f", `"${path.join(work, `${key}.key`)}"`, `"${path.join(work, file)}"`]);
  return fs.readFileSync(path.join(work, `${file}.sig`), "utf8");
}

// ---------------------------------------------------------------- server

let release; // what latest.json says in the current scenario
let zipMode = "ok";
let requests = [];
const server = http.createServer((request, response) => {
  requests.push(request.url);
  if (request.url === LATEST_JSON) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(release));
  } else if (request.url === "/new.zip") {
    let zip = fs.readFileSync(path.join(work, "new.zip"));
    if (zipMode === "tampered") {
      zip = Buffer.from(zip);
      zip[zip.length >> 1] ^= 1;
    }
    response.setHeader("content-length", zip.length);
    if (zipMode === "breaks off") {
      response.write(zip.subarray(0, zip.length >> 1), () => setTimeout(() => response.destroy(), 200));
    } else {
      response.end(zip);
    }
  } else if (request.url === "/setup.exe") {
    response.end(fs.readFileSync(path.join(work, "setup.exe")));
  } else {
    response.statusCode = 404;
    response.end();
  }
});

// ---------------------------------------------------------------- running program

/** Runs JavaScript in the window of the program that listens on the debug port. */
async function evaluate(expression) {
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
  const page = targets.find((target) => target.type === "page" && target.url.startsWith("http"));
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("no connection to the window"));
    });
    const answer = new Promise((resolve, reject) => {
      socket.onmessage = (message) => resolve(JSON.parse(message.data));
      socket.onclose = () => reject(new Error("window closed"));
    });
    const params = { expression, awaitPromise: true, returnByValue: true };
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }));
    const { result } = await answer;
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  } finally {
    socket.close();
  }
}

/** Waits until `condition` gives something. */
async function waitFor(what, condition, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const value = await condition();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(150);
  }
  throw new Error(`waited in vain for: ${what}${last ? ` (${last.message})` : ""}`);
}

const command = crate === "autoexec-studio" ? "install_info" : "update_info";
const version = async () => (await evaluate(`window.__TAURI_INTERNALS__.invoke("${command}")`)).version;
const windowText = () => evaluate("document.body.innerText");
const shows = async (key, values = {}) => {
  const text = await windowText();
  return texts.some((t) => text.includes(Object.entries(values).reduce((s, [k, v]) => s.replace(`{{${k}}}`, v), t[key])));
};
const hasButton = (key) =>
  evaluate(`[...document.querySelectorAll("button")].some((b) => ${JSON.stringify(texts.map((t) => t[key]))}.includes(b.innerText.trim()))`);
const click = (key) =>
  evaluate(`(() => {
    const labels = ${JSON.stringify(texts.map((t) => t[key]))};
    const button = [...document.querySelectorAll("button")].find((b) => labels.includes(b.innerText.trim()));
    if (!button) throw new Error("no button ${key}");
    button.click();
    return true;
  })()`);

let children = [];
/** Starts the exe like a double click, but with a debug port. */
function start(exe) {
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    stdio: "ignore",
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-allow-origins=*`,
      WALLPAPER_ENGINE: path.join(work, "no-wallpaper-engine"),
      UPDATE_TEST_LOG: path.join(work, "setup.log"),
    },
  });
  child.closed = new Promise((resolve) => child.on("exit", (code) => resolve(code ?? "killed")));
  child.on("exit", () => (child.over = true));
  children.push(child);
  return child;
}

/** Ids of programs that run from a folder of this test. Never finds other programs. */
function running() {
  const script = `Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('${work.replaceAll("'", "''")}\\', 'OrdinalIgnoreCase') } | ForEach-Object Id`;
  return execFileSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8" }).split(/\s+/).filter(Boolean);
}

async function stopAll() {
  for (const id of running()) {
    try {
      execFileSync("taskkill", ["/PID", id, "/T", "/F"], { stdio: "pipe" });
    } catch {
      // Already closed
    }
  }
  children = [];
  await waitFor("closed window", async () => {
    try {
      await fetch(`http://127.0.0.1:${debugPort}/json`);
      return false;
    } catch {
      return true;
    }
  });
}

// ---------------------------------------------------------------- scenarios

function check(condition, what) {
  if (!condition) throw new Error(`wrong: ${what}`);
}

/** A copy of the old version with files of the user next to it. */
function copyOf(folderName, exeName, { portable = true } = {}) {
  const dir = path.join(work, "copies", folderName);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  const exe = path.join(dir, exeName);
  fs.copyFileSync(path.join(work, "old.exe"), exe);
  if (portable) fs.writeFileSync(path.join(dir, "portable.txt"), "The user's own text\n");
  fs.writeFileSync(path.join(dir, "data/keep.txt"), "data of the user");
  fs.writeFileSync(path.join(dir, "notes.txt"), "a file of the user");
  fs.writeFileSync(path.join(dir, `${conf.productName}.exe.old`), "looks like a leftover, but is not ours");
  fs.mkdirSync(path.join(dir, "Real-ESRGAN/models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "Real-ESRGAN/realesrgan-ncnn-vulkan.exe"), "tool");
  fs.writeFileSync(path.join(dir, "Real-ESRGAN/models/a.bin"), "model");
  const files = () =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
        // The program itself writes into "data" while it runs
        .filter((file) => file !== exeName && (!file.startsWith("data") || file === path.join("data", "keep.txt")))
        .map((file) => [file, hash(path.join(dir, file))]),
    );
  return { dir, exe, files, before: files() };
}

const sameFiles = (copy) => {
  const now = copy.files();
  const names = new Set([...Object.keys(copy.before), ...Object.keys(now)]);
  const changed = [...names].filter((name) => copy.before[name] !== now[name]);
  check(changed.length === 0, `changed files: ${changed.join(", ")}`);
};
const isOld = (exe) => hash(exe) === hash(path.join(work, "old.exe"));
const isNew = (exe) => hash(exe) === hash(path.join(work, "new.exe"));
const leftover = (copy) => path.join(copy.dir, `${crate}-update.old`);
const offered = () => waitFor("banner", () => shows("available", { version: NEW, current: OLD, app: conf.productName }));

/** The new version runs under the name of the old exe and everything else is as before. */
async function assertUpdated(copy, oldProgram) {
  check((await Promise.race([oldProgram.closed, sleep(published ? 120000 : 20000)])) === 0, "old version did not close normally");
  await waitFor("new version", async () => (await version()) === NEW);
  check(isNew(copy.exe), "the exe is not the new version");
  await waitFor("old exe deleted", () => !fs.existsSync(leftover(copy)));
  sameFiles(copy);
  // The same latest.json again: the same version must not be offered
  await sleep(1500);
  check(!(await hasButton("install")), "the same version is offered again");
}

/** The old version still runs, was not changed and starts again. */
async function assertOldWorks(copy, oldProgram) {
  check(!oldProgram.over && (await version()) === OLD, "old version does not run any more");
  check(isOld(copy.exe), "the exe was changed");
  sameFiles(copy);
  await stopAll();
  start(copy.exe);
  await waitFor("second start", async () => (await version()) === OLD);
}

/** Clicks install and gives the error that the window shows. */
async function failingInstall() {
  await click("install");
  await waitFor("error message", () => shows("installFailed"), 40);
  return evaluate(`[...document.querySelectorAll("span[title]")].map((e) => e.title).join(" | ")`);
}

const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
// The folder itself, not "data" in it: no new files, no deleting of files in it
const lock = (dir) => execFileSync("icacls", [dir, "/deny", `${me}:(WD,AD,DC)`], { stdio: "pipe" });
const unlock = (dir) => execFileSync("icacls", [dir, "/remove:d", me], { stdio: "pipe" });

const signatures = {};
const scenarios = {
  "update": async () => {
    const copy = copyOf("update", `${conf.productName}.exe`);
    const program = start(copy.exe);
    await offered();
    check(await hasButton("install"), "no install button");
    await click("install");
    await assertUpdated(copy, program);
  },
  "exe renamed by the user": async () => {
    const copy = copyOf("Klasör ı ş (1)", "Benim programım & co.exe");
    const program = start(copy.exe);
    await offered();
    await click("install");
    await assertUpdated(copy, program);
  },
  "signed with another key": async () => {
    release.platforms["windows-x86_64-portable"].signature = signatures.otherKey;
    const copy = copyOf("other-key", "app.exe");
    const program = start(copy.exe);
    await offered();
    const error = await failingInstall();
    await assertOldWorks(copy, program);
    return error;
  },
  "file changed after signing": async () => {
    zipMode = "tampered";
    const copy = copyOf("tampered", "app.exe");
    const program = start(copy.exe);
    await offered();
    const error = await failingInstall();
    await assertOldWorks(copy, program);
    return error;
  },
  "signed for another version": async () => {
    release.platforms["windows-x86_64-portable"].signature = signatures.otherVersion;
    const copy = copyOf("other-version", "app.exe");
    const program = start(copy.exe);
    await offered();
    const error = await failingInstall();
    await assertOldWorks(copy, program);
    return error;
  },
  "download breaks off": async () => {
    zipMode = "breaks off";
    const copy = copyOf("breaks-off", "app.exe");
    const program = start(copy.exe);
    await offered();
    const error = await failingInstall();
    // The next try works
    zipMode = "ok";
    sameFiles(copy);
    check(isOld(copy.exe), "the exe was changed");
    await click("install");
    await assertUpdated(copy, program);
    return error;
  },
  "no portable entry": async () => {
    delete release.platforms["windows-x86_64-portable"];
    const copy = copyOf("no-entry", "app.exe");
    const program = start(copy.exe);
    await offered();
    check(await shows("noPortableFile"), "no message");
    check((await hasButton("download")) && !(await hasButton("install")), "no download link");
    await assertOldWorks(copy, program);
  },
  "folder not writable": async () => {
    const copy = copyOf("not-writable", "app.exe");
    lock(copy.dir);
    try {
      const program = start(copy.exe);
      await offered();
      check(await shows("folderNotWritable"), "no message");
      check((await hasButton("download")) && !(await hasButton("install")), "no download link");
      await assertOldWorks(copy, program);
    } finally {
      unlock(copy.dir);
    }
  },
  "folder not writable any more when installing": async () => {
    const copy = copyOf("locked-later", "app.exe");
    const program = start(copy.exe);
    await offered();
    lock(copy.dir);
    try {
      const error = await failingInstall();
      await assertOldWorks(copy, program);
      return error;
    } finally {
      unlock(copy.dir);
    }
  },
  "same and older version": async () => {
    for (const announced of [OLD, "0.0.0"]) {
      release.version = announced;
      const copy = copyOf("not-newer", "app.exe");
      const program = start(copy.exe);
      await waitFor("check", async () => (await version()) === OLD && requests.includes(LATEST_JSON));
      await sleep(1500);
      check(!(await hasButton("install")) && !(await hasButton("download")), `${announced} is offered`);
      await assertOldWorks(copy, program);
      await stopAll();
      requests = [];
    }
  },
  "installed copy runs the setup": async () => {
    fs.rmSync(path.join(work, "setup.log"), { force: true });
    const copy = copyOf("installed", "app.exe", { portable: false });
    const program = start(copy.exe);
    await offered();
    await click("install");
    const log = path.join(work, "setup.log");
    const args = await waitFor("setup", () => fs.existsSync(log) && fs.readFileSync(log, "utf8"));
    check((await program.closed) === 0, "program did not close for the setup");
    check(args.includes("/UPDATE") && args.includes("/P"), `setup was started with: ${args}`);
    check(requests.includes("/setup.exe") && !requests.includes("/new.zip"), `requests: ${requests}`);
    check(isOld(copy.exe), "the exe was changed");
    sameFiles(copy);
    return args;
  },
};

if (isScriptRunner) {
  scenarios["asks before it stops a running script"] = async () => {
    const copy = copyOf("running-script", "app.exe");
    const scripts = path.join(work, "copies", "scripts");
    fs.mkdirSync(scripts, { recursive: true });
    const script = path.join(scripts, "slow.js");
    const beat = path.join(scripts, "beat.txt");
    fs.rmSync(beat, { force: true });
    fs.writeFileSync(script, `setInterval(() => require("fs").appendFileSync(${JSON.stringify(beat)}, "."), 200);`);
    fs.writeFileSync(path.join(copy.dir, "data/config.json"), JSON.stringify({ folders: [{ name: "scripts", path: scripts }] }));
    const beats = () => (fs.existsSync(beat) ? fs.statSync(beat).size : 0);
    const goesOn = async () => {
      const before = beats();
      await sleep(1000);
      return beats() > before;
    };
    const program = start(copy.exe);
    await offered();
    await evaluate(`(() => {
      const channel = () => "__CHANNEL__:" + window.__TAURI_INTERNALS__.transformCallback(() => {});
      return window.__TAURI_INTERNALS__.invoke("start_session", {
        path: ${JSON.stringify(script)}, rows: 24, cols: 80, onOutput: channel(), onExit: channel(),
      });
    })()`);
    // Windows starts the script once the terminal has answered where the cursor is
    await evaluate(`window.__TAURI_INTERNALS__.invoke("write_to_session", { data: "\\x1b[1;1R" })`);
    await waitFor("script", () => beats() > 0);

    await click("install");
    await waitFor("question", () => shows("stopTitle"));
    check((await goesOn()) && isOld(copy.exe), "the script or the exe was touched before the answer");
    const cancel = ["en", "tr"].map((name) => JSON.parse(fs.readFileSync(path.join(app, `src/i18n/locales/${name}.json`), "utf8")).common.cancel);
    await evaluate(`[...document.querySelectorAll("[role=dialog] button")].find((b) => ${JSON.stringify(cancel)}.includes(b.innerText.trim())).click()`);
    await waitFor("closed question", async () => !(await shows("stopTitle")));
    check((await goesOn()) && isOld(copy.exe), "cancel did not keep the script or the exe");

    await click("install");
    await waitFor("question", () => shows("stopTitle"));
    await click("stopConfirm");
    await assertUpdated(copy, program);
    check(!(await goesOn()), "the script still runs");
    check(requests.filter((url) => url === "/new.zip").length === 1, "downloaded more than once");
  };
}

// ---------------------------------------------------------------- main

if (!options.includes("--skip-build")) {
  console.log(`${crate}: building ${published ? OLD : `${OLD} and ${NEW}`}`);
  build();
}
if (published) {
  downloadPublished();
  for (const name of Object.keys(scenarios).slice(2)) delete scenarios[name];
} else {
  signatures.otherKey = sign("new.zip", NEW, "other");
  signatures.otherVersion = sign("new.zip", OLD);
  signatures.right = sign("new.zip", NEW);
  signatures.setup = sign("setup.exe", NEW);
}
check(!isNew(path.join(work, "old.exe")), "both versions are the same file");
const failed = [];
await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
await stopAll();
for (const [name, scenario] of Object.entries(scenarios)) {
  if (only && name !== only) continue;
  const url = (file) => `http://127.0.0.1:${port}/${file}`;
  zipMode = "ok";
  requests = [];
  release = {
    version: NEW,
    notes: "test",
    pub_date: new Date().toISOString(),
    platforms: {
      "windows-x86_64": { signature: signatures.setup, url: url("setup.exe") },
      "windows-x86_64-portable": { signature: signatures.right, url: url("new.zip") },
    },
  };
  const started = Date.now();
  try {
    const detail = await scenario();
    console.log(`ok    ${crate}: ${name} (${((Date.now() - started) / 1000).toFixed(0)} s)${detail ? `\n        ${detail}` : ""}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL  ${crate}: ${name}: ${error.message}`);
    console.log(`        window: ${(await windowText().catch(() => "closed")).replaceAll("\n", " / ").slice(0, 400)}`);
  }
  await stopAll();
}
server.close();
// Data folders of the "installed" copy, only below the identifier of this test
for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
  fs.rmSync(path.join(base, IDENTIFIER), { recursive: true, force: true });
}
console.log(failed.length ? `${crate}: ${failed.length} FAILED` : `${crate}: all passed`);
process.exit(failed.length ? 1 : 0);
