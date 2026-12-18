// Parent guard: supervises one long-lived child process for the DSHgo plugin.
//
// Runs under the user-home Node runtime (never the installed DSH executable).
// The `dsh web` cookie minter has to run the installed DeepSeek Harness.exe
// because it reads the app.asar CLI, and while it lives that image locks the
// DSH installation directory. When the DSH host that asked for the minter
// disappears (quit, update, crash) this guard kills the minter's whole process
// tree within about a second, so the DSH updater can replace the directory.
//
// usage: node parent-guard.cjs <parentPid> <command> [args...]
"use strict";
const { spawn, execFileSync } = require("node:child_process");

const parentPid = Number(process.argv[2]);
const command = process.argv[3];
const args = process.argv.slice(4);

if (!parentPid || !command) {
  console.error("usage: parent-guard <parentPid> <command> [args...]");
  process.exit(2);
}

function alive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return !!(e && e.code === "EPERM");
  }
}

let child = null;
let stopping = false;

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, stdio: "ignore" });
    } else {
      try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  } catch {}
}

function shutdown(code) {
  if (stopping) return;
  stopping = true;
  if (child && child.exitCode === null) killTree(child.pid);
  process.exit(code == null ? 0 : code);
}

if (!alive(parentPid)) {
  // The requester died before we even started.
  process.exit(0);
}

child = spawn(command, args, {
  stdio: "inherit",
  windowsHide: true,
  // Same shell semantics the plugin always used for the dsh.cmd shim
  // (cmd.exe /c "…dsh.cmd" web --host …). The shell itself is a system binary.
  shell: true,
  env: process.env,
});

child.on("exit", (code) => process.exit(code == null ? 0 : code));
child.on("error", (e) => {
  console.error("parent-guard: spawn failed:", e && e.message);
  process.exit(1);
});

// Parent liveness poll: cheap and reliable, works even if the parent was
// killed hard (no exit event, no IPC disconnect). Poll fast: the DSH updater
// may start replacing the install directory right after the host process dies.
const timer = setInterval(() => {
  if (!alive(parentPid)) shutdown(0);
}, 500);
if (timer.unref) timer.unref();

process.on("exit", () => {
  if (!stopping && child && child.exitCode === null) killTree(child.pid);
});
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
  try { process.on(sig, () => shutdown(0)); } catch {}
}
