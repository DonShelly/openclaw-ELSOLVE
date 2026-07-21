// Discord plugin module implements segment behavior.
import path from "node:path";
import { Readable } from "node:stream";
import type {
  DiscordAccountConfig,
  OpenClawConfig,
  TtsConfig,
} from "openclaw/plugin-sdk/config-contracts";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { maybeControlDiscordVoiceAgentRun } from "./agent-control.js";
import { createDiscordOpusPlaybackStream } from "./audio.js";
import {
  type DiscordVoiceIngressContext,
  resolveDiscordVoiceIngressContext,
  runDiscordVoiceAgentTurn,
} from "./ingress.js";
import { formatVoiceLogPreview } from "./log-preview.js";
import { formatVoiceIngressPrompt } from "./prompt.js";
import { loadDiscordVoiceSdk } from "./sdk-runtime.js";
import {
  logVoiceVerbose,
  PLAYBACK_READY_TIMEOUT_MS,
  SPEAKING_READY_TIMEOUT_MS,
  type VoiceSessionEntry,
} from "./session.js";
import type { DiscordVoiceSpeakerContextResolver } from "./speaker-context.js";
import { synthesizeVoiceReplyAudio, transcribeVoiceAudio } from "./tts.js";

const logger = createSubsystemLogger("discord/voice");

const DISCORD_VOICE_SLOW_ACK_MS = 6_000;
const DISCORD_VOICE_STALE_SEGMENT_MS = 45_000;
// A fixed line avoids starting a second agent turn while the original turn is still running.
const DISCORD_VOICE_SLOW_ACK_TEXT = "Give me a moment — this one'll take me a couple of minutes.";

function isDiscordVoiceNoiseOnlyTranscript(transcript: string): boolean {
  let index = 0;
  let matchedNoiseTag = false;
  const skipWhitespace = () => {
    while (index < transcript.length && /\s/u.test(transcript[index] ?? "")) {
      index += 1;
    }
  };

  skipWhitespace();
  while (index < transcript.length) {
    if (transcript[index] !== "[") {
      return false;
    }
    const closingBracket = transcript.indexOf("]", index + 1);
    if (closingBracket < 0) {
      return false;
    }
    const label = transcript.slice(index + 1, closingBracket);
    if (label.length < 1 || label.length > 80 || label.includes("\r") || label.includes("\n")) {
      return false;
    }

    matchedNoiseTag = true;
    index = closingBracket + 1;
    skipWhitespace();
    if (index < transcript.length && ".!?".includes(transcript[index] ?? "")) {
      index += 1;
    }
    skipWhitespace();
  }
  return matchedNoiseTag;
}

function shouldDropQueuedSegment(params: {
  entry: VoiceSessionEntry;
  queuedAtMs?: number;
  userId: string;
}): boolean {
  const ageMs = Math.max(0, Date.now() - (params.queuedAtMs ?? Date.now()));
  const stopped = params.entry.isStopped();
  if (!stopped && ageMs <= DISCORD_VOICE_STALE_SEGMENT_MS) {
    return false;
  }
  logger.info(
    `discord voice: stale segment dropped ageMs=${Math.round(ageMs)} stopped=${stopped} guild=${params.entry.guildId} channel=${params.entry.channelId} user=${params.userId}`,
  );
  return true;
}

async function synthesizeAndEnqueueDiscordVoiceReply(params: {
  entry: VoiceSessionEntry;
  userId: string;
  kind: "slow-ack" | "reply";
  cfg: OpenClawConfig;
  override?: TtsConfig;
  replyText: string;
  speakerLabel: string;
  enqueuePlayback: (entry: VoiceSessionEntry, task: () => Promise<void>) => void;
}): Promise<void> {
  const { entry, userId, kind } = params;
  if (entry.isStopped()) {
    return;
  }

  const voiceReplyAudio = await synthesizeVoiceReplyAudio({
    cfg: params.cfg,
    override: params.override,
    replyText: params.replyText,
    speakerLabel: params.speakerLabel,
  });
  if (voiceReplyAudio.status === "empty") {
    logVoiceVerbose(
      `tts skipped (empty) kind=${kind}: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
    );
    return;
  }
  if (voiceReplyAudio.status === "failed") {
    logger.warn(
      `discord voice: TTS failed kind=${kind}: ${voiceReplyAudio.error ?? "unknown error"}`,
    );
    return;
  }
  if (entry.isStopped()) {
    if (voiceReplyAudio.mode === "stream") {
      await voiceReplyAudio.release?.();
    }
    logVoiceVerbose(
      `tts discarded for stopped session kind=${kind}: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
    );
    return;
  }
  logVoiceVerbose(
    `tts ok (${voiceReplyAudio.speakText.length} chars) kind=${kind}: guild ${entry.guildId} channel ${entry.channelId}`,
  );

  params.enqueuePlayback(entry, async () => {
    const voiceSdk = loadDiscordVoiceSdk();
    const releaseAudioStream =
      voiceReplyAudio.mode === "stream" ? voiceReplyAudio.release : undefined;
    try {
      if (entry.isStopped()) {
        return;
      }
      if (voiceReplyAudio.mode === "stream") {
        logVoiceVerbose(
          `playback start kind=${kind}: guild ${entry.guildId} channel ${entry.channelId} stream`,
        );
        const nodeStream = Readable.fromWeb(
          voiceReplyAudio.audioStream as import("node:stream/web").ReadableStream<Uint8Array>,
        );
        const resource = voiceSdk.createAudioResource(createDiscordOpusPlaybackStream(nodeStream), {
          inputType: voiceSdk.StreamType.Opus,
        });
        entry.player.play(resource);
      } else {
        logVoiceVerbose(
          `playback start kind=${kind}: guild ${entry.guildId} channel ${entry.channelId} file ${path.basename(voiceReplyAudio.audioPath)}`,
        );
        const resource = voiceSdk.createAudioResource(
          createDiscordOpusPlaybackStream(voiceReplyAudio.audioPath),
          {
            inputType: voiceSdk.StreamType.Opus,
          },
        );
        entry.player.play(resource);
      }
      await voiceSdk
        .entersState(entry.player, voiceSdk.AudioPlayerStatus.Playing, PLAYBACK_READY_TIMEOUT_MS)
        .catch(() => undefined);
      await voiceSdk
        .entersState(entry.player, voiceSdk.AudioPlayerStatus.Idle, SPEAKING_READY_TIMEOUT_MS)
        .catch(() => undefined);
      logVoiceVerbose(
        `playback done kind=${kind}: guild ${entry.guildId} channel ${entry.channelId}`,
      );
    } finally {
      await releaseAudioStream?.();
    }
  });
}

export async function processDiscordVoiceSegment(params: {
  entry: VoiceSessionEntry;
  wavPath: string;
  userId: string;
  durationSeconds: number;
  queuedAtMs?: number;
  cfg: OpenClawConfig;
  discordConfig: DiscordAccountConfig;
  runtime: RuntimeEnv;
  admissionAllowFrom?: string[];
  fetchGuildName: (guildId: string) => Promise<string | undefined>;
  speakerContext: DiscordVoiceSpeakerContextResolver;
  ingressContext?: DiscordVoiceIngressContext;
  resolveIngressContext?: () => Promise<DiscordVoiceIngressContext | null>;
  transcripts?: VoiceSessionEntry["transcripts"];
  enqueuePlayback: (entry: VoiceSessionEntry, task: () => Promise<void>) => void;
}) {
  const { entry, wavPath, userId, durationSeconds } = params;
  if (shouldDropQueuedSegment(params)) {
    return;
  }
  logVoiceVerbose(
    `segment processing (${durationSeconds.toFixed(2)}s): guild ${entry.guildId} channel ${entry.channelId}`,
  );
  const ingress =
    params.ingressContext ??
    (params.resolveIngressContext
      ? await params.resolveIngressContext()
      : await resolveDiscordVoiceIngressContext({
          entry,
          userId,
          cfg: params.cfg,
          discordConfig: params.discordConfig,
          admissionAllowFrom: params.admissionAllowFrom,
          fetchGuildName: params.fetchGuildName,
          speakerContext: params.speakerContext,
        }));
  if (!ingress) {
    logVoiceVerbose(
      `segment unauthorized: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
    );
    return;
  }
  if (shouldDropQueuedSegment(params)) {
    return;
  }
  const transcript = await transcribeVoiceAudio({
    cfg: params.cfg,
    agentId: entry.route.agentId,
    filePath: wavPath,
  });
  if (!transcript) {
    logVoiceVerbose(
      `transcription empty: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
    );
    return;
  }
  logVoiceVerbose(
    `transcription ok (${transcript.length} chars): guild ${entry.guildId} channel ${entry.channelId}`,
  );
  logVoiceVerbose(
    `transcript from ${ingress.speakerLabel} (${userId}) in guild ${entry.guildId} channel ${entry.channelId}: ${formatVoiceLogPreview(transcript)}`,
  );
  if (params.transcripts) {
    await params.transcripts.onUtterance({
      sessionId: params.transcripts.sessionId,
      startedAt: new Date().toISOString(),
      final: true,
      speaker: {
        id: userId,
        label: ingress.speakerLabel,
      },
      text: transcript,
      metadata: {
        channel: "discord",
        guildId: entry.guildId,
        channelId: entry.channelId,
        voiceSessionKey: entry.voiceSessionKey,
      },
    });
    return;
  }

  if (isDiscordVoiceNoiseOnlyTranscript(transcript)) {
    logger.info(
      `discord voice: noise-only transcript dropped guild=${entry.guildId} channel=${entry.channelId} user=${userId}`,
    );
    return;
  }

  let replyText: string;
  const control = await maybeControlDiscordVoiceAgentRun({
    entry,
    text: transcript,
  }).catch((error: unknown) => {
    logger.warn(
      `discord voice: active-run control failed; falling back to normal segment handling: ${formatErrorMessage(error)}`,
    );
    return undefined;
  });

  if (control?.handled) {
    logger.info(
      `discord voice: active-run control handled mode=${control.result.mode} ok=${control.result.ok} active=${control.result.active} reason=${control.result.reason ?? "none"} session=${entry.route.sessionKey}`,
    );
    replyText = control.speakText ?? "";
  } else {
    const prompt = formatVoiceIngressPrompt(transcript, ingress.speakerLabel);
    let slowAckPromise: Promise<void> | undefined;
    const slowAckTimer = setTimeout(() => {
      if (entry.isStopped()) {
        return;
      }
      slowAckPromise = synthesizeAndEnqueueDiscordVoiceReply({
        entry,
        userId,
        kind: "slow-ack",
        cfg: params.cfg,
        override: params.discordConfig.voice?.tts,
        replyText: DISCORD_VOICE_SLOW_ACK_TEXT,
        speakerLabel: ingress.speakerLabel,
        enqueuePlayback: params.enqueuePlayback,
      }).catch((error: unknown) => {
        logger.warn(`discord voice: slow acknowledgement failed: ${formatErrorMessage(error)}`);
      });
    }, DISCORD_VOICE_SLOW_ACK_MS);
    slowAckTimer.unref?.();
    let turn: Awaited<ReturnType<typeof runDiscordVoiceAgentTurn>> | undefined;
    try {
      turn = await runDiscordVoiceAgentTurn({
        entry,
        userId,
        message: prompt,
        cfg: params.cfg,
        discordConfig: params.discordConfig,
        runtime: params.runtime,
        context: ingress,
        admissionAllowFrom: params.admissionAllowFrom,
        fetchGuildName: params.fetchGuildName,
        speakerContext: params.speakerContext,
      });
    } finally {
      clearTimeout(slowAckTimer);
      await slowAckPromise;
    }
    if (!turn) {
      logVoiceVerbose(
        `segment unauthorized before agent turn: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
      );
      return;
    }
    replyText = turn.text;
  }

  if (!replyText) {
    logVoiceVerbose(
      `reply empty: guild ${entry.guildId} channel ${entry.channelId} user ${userId}`,
    );
    return;
  }
  logVoiceVerbose(
    `reply ok (${replyText.length} chars): guild ${entry.guildId} channel ${entry.channelId}`,
  );
  await synthesizeAndEnqueueDiscordVoiceReply({
    entry,
    userId,
    kind: "reply",
    cfg: params.cfg,
    override: params.discordConfig.voice?.tts,
    replyText,
    speakerLabel: ingress.speakerLabel,
    enqueuePlayback: params.enqueuePlayback,
  });
}
