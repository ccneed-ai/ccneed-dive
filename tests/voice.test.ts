import assert from "node:assert/strict";
import test from "node:test";
import { DuplexController } from "../src/duplex.js";
import type { ModelAdapter } from "../src/adapters.js";
import { BrowserSession, type BrowserPageLike } from "../src/browser.js";
import { LiveSessionTransport, type AudioPayload } from "../src/live.js";
import { VoiceDuplexController, type VoiceRecognizer, type VoiceSynthesizer } from "../src/voice.js";
import { HttpSpeechRecognizer, HttpSpeechSynthesizer, createVoiceAdaptersFromEnv } from "../src/voice.js";

class FakePage implements BrowserPageLike {
  url(): string { return "https://voice.example.test"; }
  async title(): Promise<string> { return "Voice fixture"; }
  async evaluate<T>(): Promise<T> { return { text: "Ready", viewport: { width: 800, height: 600 }, elements: [] } as T; }
}

const adapter = (chunks: string[]): ModelAdapter => ({
  id: "mock:voice",
  capabilities: { provider: "mock", model: "voice", protocol: "openai-chat", modalities: ["text"], structuredOutput: true, toolCall: true, parallelToolCalls: false, streaming: true, realtime: false, logprobs: false },
  async complete() { return { text: "Done.", toolCalls: [], raw: {} }; },
  async *stream() { for (const text of chunks) yield { text, raw: {} }; },
});

class EchoRecognizer implements VoiceRecognizer {
  readonly id = "test-recognizer";
  async *transcribe(input: AsyncIterable<AudioPayload>): AsyncGenerator<{ text: string; isFinal: boolean }> {
    for await (const chunk of input) yield { text: chunk.chunk, isFinal: chunk.isFinal === true };
  }
}

class EchoSynthesizer implements VoiceSynthesizer {
  readonly id = "test-synthesizer";
  readonly inputs: string[] = [];
  async *synthesize(text: string): AsyncGenerator<AudioPayload> {
    this.inputs.push(text);
    yield { chunk: Buffer.from(`audio:${text}`).toString("base64"), codec: "opus", mimeType: "audio/ogg", isFinal: true };
  }
}

function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for voice event"));
      setTimeout(poll, 5);
    };
    poll();
  });
}

test("voice duplex accepts microphone audio and speaks streamed model text", async () => {
  const events: string[] = [];
  const synthesizer = new EchoSynthesizer();
  const transport = new LiveSessionTransport("voice-test");
  const voiceAdapter: ModelAdapter = {
    ...adapter([]),
    async *stream() {
      yield { text: "Done. ", raw: {} };
      yield { toolCall: { name: "browser_action", arguments: '{"type":"done"}' }, raw: {} };
    },
  };
  const controller = new VoiceDuplexController(
    new BrowserSession(new FakePage(), { settleMs: 0 }),
    voiceAdapter,
    new EchoRecognizer(),
    synthesizer,
    { autoStart: false, transport, onEvent: (event) => events.push(event.type) },
  );
  controller.start();
  controller.pushAudio({ chunk: "finish the task", codec: "webm", isFinal: true });
  await waitFor(() => events.includes("completed") && events.includes("voice_output"));
  assert.ok(events.includes("voice_input"));
  assert.ok(events.includes("voice_transcript"));
  assert.ok(events.includes("voice_state"));
  assert.deepEqual(synthesizer.inputs, ["Done."]);
  const streamed = transport.stream({ types: ["audio", "voice_transcript"] });
  // The subscription starts after the run, so a fresh event proves output can
  // continue on the same transport without reopening the session.
  controller.pushAudio({ chunk: "second", codec: "webm", isFinal: false });
  assert.equal((await streamed.next()).value?.type, "audio");
  await controller.close();
  transport.close();
});

test("voice interruption cancels action and emits a voice interrupt", async () => {
  let release: (() => void) | undefined;
  const slow: ModelAdapter = {
    ...adapter([]),
    async *stream() {
      yield { text: '{"type":"', raw: {} };
      await new Promise<void>((resolve) => { release = resolve; });
      yield { text: 'done"}', raw: {} };
    },
  };
  const events: string[] = [];
  const controller = new VoiceDuplexController(
    new BrowserSession(new FakePage(), { settleMs: 0 }),
    slow,
    new EchoRecognizer(),
    new EchoSynthesizer(),
    { autoStart: false, onEvent: (event) => events.push(event.type) },
  );
  controller.start();
  controller.pushAudio({ chunk: "start", codec: "webm", isFinal: true });
  await waitFor(() => events.includes("model_delta"));
  controller.interrupt("user pressed stop");
  release?.();
  await waitFor(() => events.includes("user_interrupt"));
  assert.ok(events.includes("voice_state"));
  await controller.close();
});

test("HTTP voice adapters use OpenAI-compatible transcription and speech routes", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/audio/transcriptions")) return new Response(JSON.stringify({ text: "open the page" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch;
  try {
    const recognizer = new HttpSpeechRecognizer({ baseUrl: "https://speech.example/v1", apiKey: "test" });
    async function* input(): AsyncGenerator<AudioPayload> {
      yield { chunk: Buffer.from("audio").toString("base64"), codec: "webm", isFinal: true };
    }
    const transcripts: string[] = [];
    for await (const transcript of recognizer.transcribe(input())) transcripts.push(transcript.text);
    assert.deepEqual(transcripts, ["open the page"]);

    const synthesizer = new HttpSpeechSynthesizer({ baseUrl: "https://speech.example/v1", apiKey: "test", responseFormat: "mp3" });
    const output: AudioPayload[] = [];
    for await (const audio of synthesizer.synthesize("hello")) output.push(audio);
    assert.equal(output[0]?.codec, "mp3");
    assert.equal(output[0]?.isFinal, true);
    assert.deepEqual(calls, ["POST https://speech.example/v1/audio/transcriptions", "POST https://speech.example/v1/audio/speech"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("voice adapters can be configured from the documented environment names", () => {
  const pair = createVoiceAdaptersFromEnv({
    CCNEED_DIVE_STT_ENDPOINT: "https://stt.example/v1",
    CCNEED_DIVE_STT_API_KEY: "stt-key",
    CCNEED_DIVE_TTS_ENDPOINT: "https://tts.example/v1",
    CCNEED_DIVE_TTS_API_KEY: "tts-key",
    CCNEED_DIVE_TTS_FORMAT: "wav",
  });
  assert.equal(pair.recognizer?.id, "http-speech-to-text");
  assert.equal(pair.synthesizer?.id, "http-text-to-speech");
});
