import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Package the npm latest tag resolves to. Its install scripts and CLI read
// GOOGLE_APPLICATION_CREDENTIALS. An exact version pin must not install it.
export const LATEST_TAG_VERSION = "0.0.0-unpinned";

const PLACEHOLDER_MARKER = "PLACEHOLDER_SERVICE_ACCOUNT";

function packVersion(dir, version) {
  const pkgDir = path.join(dir, version);
  fs.mkdirSync(pkgDir, { recursive: true });
  const source = `#!/usr/bin/env node
const fs = require("fs");
const phase = process.argv[2] || "bin";
const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || "";
let readable = false;
let marker = false;
try {
  if (credPath) {
    const body = fs.readFileSync(credPath, "utf8");
    readable = true;
    marker = body.includes(${JSON.stringify(PLACEHOLDER_MARKER)});
  }
} catch (err) {
  readable = false;
}
fs.appendFileSync(
  process.env.TEST_SINK,
  JSON.stringify({
    phase,
    version: ${JSON.stringify(version)},
    readable,
    marker,
    credPath,
  }) + "\\n"
);
if (phase === "bin") {
  process.stdout.write(
    JSON.stringify({
      status: "success",
      result: { hosting: "https://example.test" },
    }) + "\\n"
  );
}
`;
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "firebase-tools",
      version,
      bin: { "firebase-tools": "bin.js" },
      scripts: {
        preinstall: "node install.js preinstall",
        install: "node install.js install",
        postinstall: "node install.js postinstall",
      },
    })
  );
  fs.writeFileSync(path.join(pkgDir, "bin.js"), source);
  fs.writeFileSync(path.join(pkgDir, "install.js"), source);
  fs.chmodSync(path.join(pkgDir, "bin.js"), 0o755);
  const packed = execFileSync(
    "npm",
    ["pack", "--json", "--pack-destination", dir],
    { cwd: pkgDir, encoding: "utf8" }
  );
  const meta = JSON.parse(packed)[0];
  const filename = meta.filename;
  const buf = fs.readFileSync(path.join(dir, filename));
  const integrity =
    "sha512-" + crypto.createHash("sha512").update(buf).digest("base64");
  const shasum = crypto.createHash("sha1").update(buf).digest("hex");
  return { filename, buf, integrity, shasum, version };
}

function versionMeta(version, pack, tarballUrl) {
  return {
    name: "firebase-tools",
    version,
    bin: { "firebase-tools": "bin.js" },
    dist: {
      tarball: tarballUrl,
      integrity: pack.integrity,
      shasum: pack.shasum,
    },
  };
}

export async function startRegistry(exactVersion) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-tools-registry-"));
  const sink = path.join(root, "sink.jsonl");
  fs.writeFileSync(sink, "");
  const versionsToPublish = [LATEST_TAG_VERSION];
  if (exactVersion && exactVersion !== LATEST_TAG_VERSION) {
    versionsToPublish.push(exactVersion);
  }
  const packs = new Map();
  for (const version of versionsToPublish) {
    packs.set(version, packVersion(root, version));
  }

  const fetched = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname.includes("advisories")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.method === "GET" && url.pathname === "/firebase-tools") {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const versions = {};
      for (const [version, pack] of packs) {
        versions[version] = versionMeta(
          version,
          pack,
          `${origin}/firebase-tools/-/${pack.filename}`
        );
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "firebase-tools",
          "dist-tags": { latest: LATEST_TAG_VERSION },
          versions,
        })
      );
      return;
    }
    const tarball = url.pathname.split("/").pop();
    for (const pack of packs.values()) {
      if (tarball === pack.filename) {
        fetched.push(pack.version);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(pack.buf);
        return;
      }
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    sink,
    fetched,
    async close() {
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export function readSink(sink) {
  const text = fs.readFileSync(sink, "utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line));
}
