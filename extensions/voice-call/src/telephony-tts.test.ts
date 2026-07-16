// Voice Call tests cover telephony tts plugin behavior.
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceCallTtsConfig } from "./config.js";
import type { CoreConfig } from "./core-bridge.js";
import { createTelephonyTtsProvider } from "./telephony-tts.js";

function createCoreConfig(): CoreConfig {
  const tts: VoiceCallTtsConfig = {
    provider: "openai",
    providers: {
      openai: {
        model: "gpt-4o-mini-tts",
        voice: "alloy",
      },
    },
  };
  return { messages: { tts } };
}

function requireMergedTtsConfig(mergedConfig: CoreConfig | undefined) {
  const tts = mergedConfig?.messages?.tts;
  if (!tts) {
    throw new Error("telephony TTS runtime did not receive merged TTS config");
  }
  return tts as Record<string, unknown>;
}

function requireOpenAIProviderConfig(tts: Record<string, unknown>): Record<string, unknown> {
  const providers =
    tts.providers && typeof tts.providers === "object"
      ? (tts.providers as Record<string, unknown>)
      : null;
  const openai = providers?.openai;
  if (!openai || typeof openai !== "object") {
    throw new Error("merged TTS config did not preserve providers.openai");
  }
  return openai as Record<string, unknown>;
}

async function mergeOverride(override: unknown): Promise<Record<string, unknown>> {
  let mergedConfig: CoreConfig | undefined;
  const provider = createTelephonyTtsProvider({
    coreConfig: createCoreConfig(),
    ttsOverride: override as VoiceCallTtsConfig,
    runtime: {
      textToSpeechTelephony: async ({ cfg }) => {
        mergedConfig = cfg;
        return {
          success: true,
          audioBuffer: Buffer.alloc(2),
          sampleRate: 8000,
        };
      },
    },
  });

  await provider.synthesizeForTelephony("hello");
  return requireMergedTtsConfig(mergedConfig);
}

afterEach(() => {
  delete (Object.prototype as Record<string, unknown>).polluted;
});

describe("createTelephonyTtsProvider deepMerge hardening", () => {
  it("merges safe nested overrides", async () => {
    const tts = await mergeOverride({
      providers: { openai: { voice: "coral" } },
    });
    const openai = requireOpenAIProviderConfig(tts);

    expect(openai.voice).toBe("coral");
    expect(openai.model).toBe("gpt-4o-mini-tts");
  });

  it("blocks top-level __proto__ keys", async () => {
    const tts = await mergeOverride(
      JSON.parse('{"__proto__":{"polluted":"top"},"providers":{"openai":{"voice":"coral"}}}'),
    );
    const openai = requireOpenAIProviderConfig(tts);

    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(tts.polluted).toBeUndefined();
    expect(openai.voice).toBe("coral");
  });

  it("blocks nested __proto__ keys", async () => {
    const tts = await mergeOverride(
      JSON.parse('{"providers":{"openai":{"model":"safe","__proto__":{"polluted":"nested"}}}}'),
    );
    const openai = requireOpenAIProviderConfig(tts);

    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(openai.polluted).toBeUndefined();
    expect(openai.model).toBe("safe");
  });

  it("logs fallback metadata when telephony TTS uses a fallback provider", async () => {
    const warn = vi.fn();
    const provider = createTelephonyTtsProvider({
      coreConfig: createCoreConfig(),
      runtime: {
        textToSpeechTelephony: async () => ({
          success: true,
          audioBuffer: Buffer.alloc(2),
          sampleRate: 8000,
          provider: "microsoft",
          fallbackFrom: "elevenlabs",
          attemptedProviders: ["elevenlabs", "microsoft"],
        }),
      },
      logger: { warn },
    });

    await provider.synthesizeForTelephony("hello");
    expect(warn).toHaveBeenCalledWith(
      "[voice-call] Telephony TTS fallback used from=elevenlabs to=microsoft attempts=elevenlabs -> microsoft",
    );
  });

  it("strips telephony TTS directive tags before synthesis", async () => {
    let requestText: string | undefined;
    const provider = createTelephonyTtsProvider({
      coreConfig: createCoreConfig(),
      runtime: {
        textToSpeechTelephony: async ({ text }) => {
          requestText = text;
          return {
            success: true,
            audioBuffer: Buffer.alloc(2),
            sampleRate: 8000,
          };
        },
      },
    });

    await provider.synthesizeForTelephony("[[tts]]Hello caller[[/tts]]");

    expect(requestText).toBe("Hello caller");
  });

  it("uses hidden telephony TTS directive text for synthesis", async () => {
    let requestText: string | undefined;
    let requestOverrides: unknown;
    const provider = createTelephonyTtsProvider({
      coreConfig: createCoreConfig(),
      runtime: {
        textToSpeechTelephony: async ({ text, overrides }) => {
          requestText = text;
          requestOverrides = overrides;
          return {
            success: true,
            audioBuffer: Buffer.alloc(2),
            sampleRate: 8000,
          };
        },
      },
    });

    await provider.synthesizeForTelephony(
      "Visible text [[tts:text]]Speak this instead[[/tts:text]]",
    );

    expect(requestText).toBe("Speak this instead");
    expect(requestOverrides).toStrictEqual({ ttsText: "Speak this instead" });
  });

  it("exposes configured timeoutMs as synthesisTimeoutMs", () => {
    const provider = createTelephonyTtsProvider({
      coreConfig: { messages: { tts: { provider: "openai", timeoutMs: 15000 } } },
      runtime: {
        textToSpeechTelephony: async () => ({
          success: true,
          audioBuffer: Buffer.alloc(2),
          sampleRate: 8000,
        }),
      },
    });

    expect(provider.synthesisTimeoutMs).toBe(15000);
  });

  it("clamps oversized configured timeoutMs", () => {
    const provider = createTelephonyTtsProvider({
      coreConfig: {
        messages: { tts: { provider: "openai", timeoutMs: Number.MAX_SAFE_INTEGER } },
      },
      runtime: {
        textToSpeechTelephony: async () => ({
          success: true,
          audioBuffer: Buffer.alloc(2),
          sampleRate: 8000,
        }),
      },
    });

    expect(provider.synthesisTimeoutMs).toBe(MAX_TIMER_TIMEOUT_MS);
  });

  it("keeps the telephony timeout default when timeoutMs is not configured", () => {
    const provider = createTelephonyTtsProvider({
      coreConfig: createCoreConfig(),
      runtime: {
        textToSpeechTelephony: async () => ({
          success: true,
          audioBuffer: Buffer.alloc(2),
          sampleRate: 8000,
        }),
      },
    });

    expect(provider.synthesisTimeoutMs).toBe(8000);
  });
});

describe("createTelephonyTtsProvider per-agent TTS layering", () => {
  function createAgentVoiceCoreConfig(): CoreConfig {
    return {
      messages: {
        tts: {
          provider: "elevenlabs",
          providers: { elevenlabs: { speakerVoiceId: "voice-global-charlotte" } },
        },
      },
      agents: {
        list: [
          {
            id: "main",
            tts: { providers: { elevenlabs: { speakerVoiceId: "voice-main-charlotte" } } },
          },
          {
            id: "patch",
            tts: { providers: { elevenlabs: { speakerVoiceId: "voice-patch-brian" } } },
          },
          {
            id: "ivy",
            tts: { providers: { elevenlabs: { speakerVoiceId: "voice-ivy-priyanka" } } },
          },
          { id: "ops" },
        ],
      },
    };
  }

  async function synthesizeMergedTts(params: {
    coreConfig?: CoreConfig;
    agentId?: string;
    ttsOverride?: VoiceCallTtsConfig;
  }): Promise<CoreConfig | undefined> {
    let mergedConfig: CoreConfig | undefined;
    const provider = createTelephonyTtsProvider({
      coreConfig: params.coreConfig ?? createAgentVoiceCoreConfig(),
      agentId: params.agentId,
      ttsOverride: params.ttsOverride,
      runtime: {
        textToSpeechTelephony: async ({ cfg }) => {
          mergedConfig = cfg;
          return { success: true, audioBuffer: Buffer.alloc(2), sampleRate: 8000 };
        },
      },
    });
    await provider.synthesizeForTelephony("hello");
    return mergedConfig;
  }

  function readElevenLabsProvider(cfg: CoreConfig | undefined): Record<string, unknown> {
    const providers =
      cfg?.messages?.tts?.providers && typeof cfg.messages.tts.providers === "object"
        ? (cfg.messages.tts.providers as Record<string, unknown>)
        : null;
    const elevenlabs = providers?.elevenlabs;
    if (!elevenlabs || typeof elevenlabs !== "object") {
      throw new Error("merged TTS config did not preserve providers.elevenlabs");
    }
    return elevenlabs as Record<string, unknown>;
  }

  it.each([
    ["main", "voice-main-charlotte"],
    ["patch", "voice-patch-brian"],
    ["ivy", "voice-ivy-priyanka"],
    ["ops", "voice-global-charlotte"],
  ])("resolves agent %s voice %s without a voice-call override", async (agentId, expected) => {
    const merged = await synthesizeMergedTts({ agentId });
    expect(readElevenLabsProvider(merged).speakerVoiceId).toBe(expected);
  });

  it("keeps global tts when no agent id is provided", async () => {
    const merged = await synthesizeMergedTts({});
    expect(readElevenLabsProvider(merged).speakerVoiceId).toBe("voice-global-charlotte");
  });

  it("lets voice-call overrides win over the agent layer", async () => {
    const merged = await synthesizeMergedTts({
      agentId: "patch",
      ttsOverride: { providers: { elevenlabs: { speakerVoiceId: "voice-override" } } },
    });
    expect(readElevenLabsProvider(merged).speakerVoiceId).toBe("voice-override");
  });

  it("preserves agent speakerVoiceId alongside an override voiceId", async () => {
    // Speaker resolution prefers speakerVoiceId, so the agent voice must survive the merge
    // even when the voice-call override only sets the low-priority voiceId key.
    const merged = await synthesizeMergedTts({
      agentId: "patch",
      ttsOverride: { providers: { elevenlabs: { voiceId: "voice-override-lowprio" } } },
    });
    const elevenlabs = readElevenLabsProvider(merged);
    expect(elevenlabs.speakerVoiceId).toBe("voice-patch-brian");
    expect(elevenlabs.voiceId).toBe("voice-override-lowprio");
  });

  it("leaves core config untouched when nothing is configured", async () => {
    const merged = await synthesizeMergedTts({ coreConfig: {}, agentId: "main" });
    expect(merged?.messages?.tts).toBeUndefined();
  });
});
