// Entry point of the WhatsApp bridge (systemd unit govagent-bridge on the EC2
// instance). Wires SSM config, the Baileys socket, the outbound loop and the
// inbound handler together, and shuts down cleanly on SIGTERM/SIGINT.
// Usage: node bridge.mjs [--selftest]

import type { WAMessage } from "@whiskeysockets/baileys";
import { ulid } from "ulid";
import { createAwsAdapters } from "./aws.js";
import { quietConsole } from "./baileys-log.js";
import { createInstinctJidWatcher, loadConfig } from "./config.js";
import { createInboundHandler } from "./inbound.js";
import { loadLastJob } from "./last-job.js";
import { crashInfo, createLog, errInfo } from "./log.js";
import { abortableSleep, createPacer, runOutboundLoop, systemClock } from "./outbound.js";
import { runSelftest } from "./selftest.js";
import { startWhatsApp, type WhatsAppLink } from "./whatsapp.js";

const IGNORED_LOG_INTERVAL_MS = 5 * 60_000;
const SHUTDOWN_WAIT_MS = 10_000;

const print = (text: string) => process.stdout.write(`${text}\n`);

// Node's own crash report prints the whole error object, and Baileys' errors can carry a WhatsApp node.
const crash = (err: unknown) => {
  print(`FATAL ${JSON.stringify(crashInfo(err))}`);
  process.exit(1);
};

async function main(argv: string[]): Promise<void> {
  if (argv.includes("--selftest")) {
    runSelftest(print);
    process.exit(0);
  }

  const log = createLog();
  quietConsole(log);
  const { config, missing, warnings } = loadConfig(process.env);
  for (const warning of warnings) log.warn(warning);
  if (missing.length > 0) {
    log.error("missing environment variables (see /etc/govagent-bridge.env)", { missing });
    process.exit(1);
  }

  const aws = createAwsAdapters(config);
  const instinct = createInstinctJidWatcher({
    read: () => aws.readParameter(config.instinctJidParam),
    paramName: config.instinctJidParam,
    log,
  });
  await instinct.start();
  const lastJob = await loadLastJob(config.lastJobFile, log);
  const shutdown = new AbortController();
  let wa: WhatsAppLink | null = null;

  const inbound = createInboundHandler<WAMessage>({
    instinctJid: instinct.current,
    download: (msg) => (wa ? wa.downloadMedia(msg) : Promise.reject(new Error("WhatsApp is not started"))),
    screenshots: aws.screenshots,
    queue: aws.inbound,
    lastJobId: lastJob.get,
    newId: () => ulid(),
    now: () => new Date(),
    log,
    sleep: (ms) => abortableSleep(ms, shutdown.signal),
  });

  const logIgnored = () => {
    const counts = inbound.takeIgnoredCounts();
    if (Object.keys(counts).length > 0) log.info("ignored WhatsApp messages (not forwarded)", counts);
  };
  const ignoredTimer = setInterval(logIgnored, IGNORED_LOG_INTERVAL_MS);
  ignoredTimer.unref();

  let outboundLoop: Promise<void> = Promise.resolve();
  let stopping = false;
  const stop = async (exitCode: number) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { exitCode });
    shutdown.abort();
    instinct.stop();
    clearInterval(ignoredTimer);
    const timeout = () => abortableSleep(SHUTDOWN_WAIT_MS);
    await Promise.race([outboundLoop, timeout()]);
    await Promise.race([inbound.idle(), timeout()]);
    wa?.close();
    logIgnored();
    process.exit(exitCode);
  };
  process.on("SIGTERM", () => void stop(0));
  process.on("SIGINT", () => void stop(0));
  // Baileys sometimes rejects promises nobody awaits; log them instead of crashing the link.
  process.on("unhandledRejection", (reason) => log.error("unhandled rejection", errInfo(reason)));
  process.on("uncaughtException", crash);

  wa = await startWhatsApp({
    authDir: config.authDir,
    pairingCodeFile: config.pairingCodeFile,
    pairPhoneParam: config.pairPhoneParam,
    readPairPhone: () => aws.readParameter(config.pairPhoneParam),
    onUpsert: inbound.onUpsert,
    onPhoneNumberShare: inbound.onPhoneNumberShare,
    onFatal: (exitCode) => void stop(exitCode),
    log,
    print,
    baileysLogLevel: config.baileysLogLevel,
  });
  log.info("bridge started", { minSendGapMs: config.minSendGapMs, region: config.region });

  outboundLoop = runOutboundLoop(
    {
      queue: aws.outbound,
      wa,
      instinctJid: instinct.current,
      pacer: createPacer(config.minSendGapMs, systemClock),
      onSent: lastJob.set,
      log,
      clock: systemClock,
    },
    shutdown.signal,
  );
}

main(process.argv.slice(2)).catch(crash);
