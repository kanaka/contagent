#!/usr/bin/env node
"use strict";
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");

const debug = process.env.HERDR_PROXY_DEBUG === "1";
const log = debug ? (...a) => console.error("[herdr-proxy]", ...a) : () => {};

// Methods whose response carries a fresh shell pane (result.pane or result.root_pane).
const CREATES = new Set(["pane.split", "tab.create", "workspace.create"]);
// Worktrees live outside the container's mounts, so a pane can't follow them in.
const BLOCKED = new Set(["worktree.create", "worktree.open", "worktree.remove"]);
const BLOCKED_MESSAGE = "herdr worktrees are not available: you are running inside a container, and worktrees " +
  "would be created on the host outside it. This is intentional; do not try to work around it or leave the " +
  "container. If you need a worktree, ask the user.";
// The new pane's host shell has its own herdr identity; carry it into the container.
// The login banner was already shown in the launching pane, so hush it in new ones.
const ENV_ARGS = ["-e", "HERDR_PANE_ID", "-e", "HERDR_TAB_ID", "-e", "HERDR_WORKSPACE_ID", "-e", "CONTAGENT_MOTD="];

/**
 * Calls onLine for each newline-terminated line read from stream.
 * @param {net.Socket} stream
 * @param {(line: string, msg: object|undefined) => void} onLine gets the raw line and its parsed JSON, if any
 */
function readLines(stream, onLine) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl + 1);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch {}
      onLine(line, msg);
    }
  });
}

/**
 * Starts a herdr socket proxy that passes everything through, except that panes
 * created through it start a shell in the container instead of on the host.
 * @param {{upstreamSocket: string}} opts
 * @returns {Promise<{socketPath: string, setContainerId: (id: string) => void, shutdown: () => Promise<void>}>}
 */
function start({ upstreamSocket }) {
  const proxyPath = path.join(os.tmpdir(), `herdr-proxy-${process.pid}.sock`);
  try { fs.unlinkSync(proxyPath); } catch {}

  let containerId = null;
  const execArgv = (cwd, command = []) =>
    ["docker", "exec", "-it", ...(cwd ? ["-w", cwd] : []), ...ENV_ARGS, containerId, "/entrypoint.sh", ...command];

  function wrapLayout(node) {
    if (node?.type === "split") { wrapLayout(node.first); wrapLayout(node.second); }
    else if (node?.type === "pane" && !node.pane_id) node.command = execArgv(node.cwd, node.command || []);
  }

  function enterContainer(paneId) {
    log("new pane", paneId, "entering container");
    const text = `exec docker exec -it -w "$PWD" ${ENV_ARGS.join(" ")} ${containerId} /entrypoint.sh || exit\n`;
    const conn = net.createConnection(upstreamSocket);
    conn.write(JSON.stringify({ id: "_proxy_enter", method: "pane.send_text", params: { pane_id: paneId, text } }) + "\n");
    conn.once("data", () => conn.end());
    conn.on("error", e => log("send_text error", e.message));
  }

  const server = net.createServer(client => {
    log("client connected");
    const upstream = net.createConnection(upstreamSocket);
    const pending = new Set();

    readLines(client, (line, msg) => {
      if (BLOCKED.has(msg?.method)) {
        log("blocked", msg.method);
        client.write(JSON.stringify({ id: msg.id, error: { code: "bad_request", message: BLOCKED_MESSAGE } }) + "\n");
        return;
      }
      if (msg?.method === "layout.apply" && msg.params?.root) {
        wrapLayout(msg.params.root);
        line = JSON.stringify(msg) + "\n";
      } else if (CREATES.has(msg?.method)) pending.add(msg.id);
      upstream.write(line);
    });

    readLines(upstream, (line, msg) => {
      client.write(line);
      if (!msg || !pending.delete(msg.id)) return;
      const r = msg.result;
      const paneId = r?.pane?.pane_id ?? r?.root_pane?.pane_id;
      if (paneId) enterContainer(paneId);
    });

    client.on("error", e => { log("client error", e.message); upstream.destroy(); });
    upstream.on("error", e => { log("upstream error", e.message); client.destroy(); });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(proxyPath, () => {
      log(`listening at ${proxyPath}, proxying to ${upstreamSocket}`);
      resolve({
        socketPath: proxyPath,
        setContainerId: id => { containerId = id; },
        shutdown: () => new Promise(res => {
          server.close(() => {
            try { fs.unlinkSync(proxyPath); } catch {}
            res();
          });
        }),
      });
    });
  });
}

module.exports = { start };
