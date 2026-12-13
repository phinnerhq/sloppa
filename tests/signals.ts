// Bun's subprocess.kill() on Windows terminates immediately. Deliver the
// event to the CLI's actual listeners so its finalizers get a chance to run.
if (process.send) {
  process.once("message", (signal) => {
    if (signal === "SIGINT" || signal === "SIGTERM") process.emit(signal, signal)
  })
}

export function interruptible(url: string, args: string[]) {
  const windows = process.platform === "win32"
  const preload = windows ? ["--preload", import.meta.path] : []
  const child = Bun.spawn([process.execPath, "--no-env-file", ...preload, "src/main.ts", ...args], {
    env: { ...process.env, SLOPPA_URL: url, SLOPPA_TOKEN: "test" },
    ...(windows && { ipc() {} }),
    stdout: "pipe",
    stderr: "pipe"
  })
  function interrupt(signal: "SIGINT" | "SIGTERM") {
    if (windows) child.send(signal)
    else child.kill(signal)
  }
  return { child, interrupt }
}
