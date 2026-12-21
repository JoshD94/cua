#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runSkydiveBenchmark } from "./bench.mjs";
import { createCuaClient } from "./cua-client.mjs";
import { DEFAULT_SOCKET_PATH, sendDaemonRequest, startSkydiveDaemon } from "./daemon.mjs";
import { runSkydive } from "./runner.mjs";
import { createSteerController, synthesizeElevenLabs, transcribeAudio } from "./voice.mjs";

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    } else {
      pos.push(arg);
    }
  }
  return { pos, flags };
}

function attachInteractiveKeys(steer) {
  if (!process.stdin.isTTY) return () => {};
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const onData = chunk => { steer.feedKey(chunk.toString("utf8")); };
  process.stdin.on("data", onData);
  return () => {
    process.stdin.off("data", onData);
    try { process.stdin.setRawMode(false); } catch {}
    process.stdin.pause();
  };
}

async function cmdRun(pos, flags) {
  const goal = pos.join(" ").trim();
  const audioPath = typeof flags.audio === "string" ? flags.audio : null;
  if (!goal && !audioPath) {
    process.stderr.write("usage: skydive run [goal] [--audio file.pcm|file.mp3] [--engine gemini-live|claude-haiku|claude-sonnet|agy-hydrogen|agy-neon] [--escalate claude-haiku|claude-sonnet|none] [--url URL] [--app APP] [--dry-run] [--vision auto|always|never] [--allow send,post,pay,delete] [--speak] [--no-daemon] [--json]\n");
    process.exit(2);
  }
  const useDaemon = !flags["no-daemon"] && !flags.engine && !flags.escalate && existsSync(DEFAULT_SOCKET_PATH);
  if (useDaemon) {
    try {
      const res = await sendDaemonRequest({
        op: "run",
        goal,
        audioPath,
        url: typeof flags.url === "string" ? flags.url : null,
        app: typeof flags.app === "string" ? flags.app : null,
        dryRun: Boolean(flags["dry-run"]),
        allowDestructive: flags["allow-destructive"],
        allow: typeof flags.allow === "string" ? flags.allow : undefined,
        keepDeliverable: Boolean(flags.keep),
        speak: Boolean(flags.speak),
        sttProvider: typeof flags.stt === "string" ? flags.stt : "elevenlabs",
      }, {
        onEvent: step => {
          if (!flags.json) {
            const ops = (step.actions ?? []).map(a => a.op + (a.el !== undefined ? `(${a.el})` : "")).join(", ");
            process.stderr.write(`[step ${step.step}] ${step.engine} perc=${step.perceptionMs}ms model=${step.modelMs}ms exec=${step.execMs}ms c=${step.c ?? "?"} -> ${ops}${step.blocked ? ` BLOCKED: ${step.blocked}` : ""}\n`);
          }
        },
      });
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`[${res.status}] ${res.summary} (${res.steps} steps, ${res.actionsExecuted} actions, ${res.totalMs} ms total, avg model ${res.avgModelMs} ms, cost $0)\n`);
      process.exitCode = res.ok || res.status === "confirm_required" ? 0 : 1;
      return;
    } catch {}
  }
  const { cua, close } = createCuaClient();
  const steer = createSteerController();
  const detachKeys = attachInteractiveKeys(steer);
  try {
    const res = await runSkydive({
      cua,
      goal,
      audioPath,
      url: typeof flags.url === "string" ? flags.url : null,
      app: typeof flags.app === "string" ? flags.app : null,
      primary: typeof flags.engine === "string" ? flags.engine : "claude-haiku",
      escalate: flags.escalate === "none" ? null : (typeof flags.escalate === "string" ? flags.escalate : "claude-sonnet"),
      vision: typeof flags.vision === "string" ? flags.vision : "auto",
      maxSteps: flags["max-steps"] ? Number(flags["max-steps"]) : 12,
      maxMs: flags["max-ms"] ? Number(flags["max-ms"]) : 45_000,
      dryRun: Boolean(flags["dry-run"]),
      allowDestructive: flags["allow-destructive"],
      allow: typeof flags.allow === "string" ? flags.allow : undefined,
      keepDeliverable: Boolean(flags.keep),
      speak: Boolean(flags.speak),
      sttProvider: typeof flags.stt === "string" ? flags.stt : "elevenlabs",
      steerController: steer,
      onStep: step => {
        if (!flags.json) {
          const ops = (step.actions ?? []).map(a => a.op + (a.el !== undefined ? `(${a.el})` : "")).join(", ");
          process.stderr.write(`[step ${step.step}] ${step.engine} perc=${step.perceptionMs}ms model=${step.modelMs}ms exec=${step.execMs}ms c=${step.c ?? "?"} -> ${ops}${step.blocked ? ` BLOCKED: ${step.blocked}` : ""}\n`);
        }
      },
    });
    if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else process.stdout.write(`[${res.status}] ${res.summary} (${res.steps} steps, ${res.actionsExecuted} actions, ${res.totalMs} ms total, avg model ${res.avgModelMs} ms, cost $0)\n`);
    process.exitCode = res.ok || res.status === "confirm_required" ? 0 : 1;
  } finally {
    detachKeys();
    await close();
  }
}

async function cmdDaemon(flags) {
  const daemon = await startSkydiveDaemon({
    primary: typeof flags.engine === "string" ? flags.engine : "claude-haiku",
    escalate: flags.escalate === "none" ? null : (typeof flags.escalate === "string" ? flags.escalate : "claude-sonnet"),
  });
  process.stderr.write(`skydive daemon ready on ${daemon.socketPath} (prewarm ${daemon.prewarmMs} ms)\n`);
  const shutdown = () => { void daemon.stop().finally(() => process.exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdSpeak(pos, flags) {
  const text = pos.join(" ").trim();
  if (!text || typeof flags.out !== "string") {
    process.stderr.write("usage: skydive speak <text> --out <file.mp3> [--voice <id>]\n");
    process.exit(2);
  }
  const res = await synthesizeElevenLabs(text, {
    outPath: flags.out,
    ...(typeof flags.voice === "string" ? { voiceId: flags.voice } : {}),
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
}

async function cmdTranscribe(pos, flags) {
  const file = pos[0];
  if (!file) {
    process.stderr.write("usage: skydive transcribe <audio-file> [--stt auto|deepgram|apple]\n");
    process.exit(2);
  }
  const res = await transcribeAudio(file, { provider: typeof flags.stt === "string" ? flags.stt : "auto" });
  process.stdout.write(`${JSON.stringify(res)}\n`);
}

async function cmdBench(flags) {
  const engines = typeof flags.engines === "string"
    ? flags.engines.split(",").map(s => s.trim()).filter(Boolean)
    : ["claude-haiku", "claude-sonnet", "agy-hydrogen"];
  const report = await runSkydiveBenchmark({
    ...(typeof flags.out === "string" ? { outDir: flags.out } : {}),
    primary: typeof flags.engine === "string" ? flags.engine : "claude-haiku",
    escalate: flags.escalate === "none" ? null : (typeof flags.escalate === "string" ? flags.escalate : "claude-sonnet"),
    sttProvider: typeof flags.stt === "string" ? flags.stt : "auto",
    compareEngines: engines,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.passed === report.total ? 0 : 1;
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  if (sub === "run") return cmdRun(pos, flags);
  if (sub === "daemon") return cmdDaemon(flags);
  if (sub === "speak") return cmdSpeak(pos, flags);
  if (sub === "transcribe") return cmdTranscribe(pos, flags);
  if (sub === "bench") return cmdBench(flags);
  process.stderr.write("usage: skydive <run|daemon|speak|transcribe|bench> [args...]\n");
  process.exit(2);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  });
}
