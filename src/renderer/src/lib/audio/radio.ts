// Renderer audio for the radio: mic capture and ATC playback at 24 kHz.
// The mic is open only while the AI is connected; audio is forwarded only
// while keyed. Raw audio goes to main over IPC; the API key never comes here.

const RATE = 24000;

export class Radio {
  private ctx: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private capture: AudioWorkletNode | null = null;
  private player: AudioWorkletNode | null = null;
  private keyed = false;
  error: string | null = null;

  async start(): Promise<void> {
    if (this.ctx) return;
    try {
      const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      const base = document.baseURI;
      await ctx.audioWorklet.addModule(new URL('capture-worklet.js', base).href);
      await ctx.audioWorklet.addModule(new URL('playback-worklet.js', base).href);
      this.ctx = ctx;

      this.player = new AudioWorkletNode(ctx, 'playback-processor', { outputChannelCount: [1] });
      this.player.connect(ctx.destination);
      this.player.port.onmessage = (
        e: MessageEvent<{ itemId: string | null; playedSamples: number; playing: boolean }>,
      ) => {
        const m = e.data;
        window.atc.aiPlayback({
          itemId: m.itemId,
          playedMs: (m.playedSamples / RATE) * 1000,
          playing: m.playing,
        });
      };

      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const src = ctx.createMediaStreamSource(this.mic);
      this.capture = new AudioWorkletNode(ctx, 'capture-processor', { numberOfOutputs: 0 });
      this.capture.port.onmessage = (e: MessageEvent<Int16Array>) => window.atc.aiAudio(e.data);
      src.connect(this.capture);
      this.setKeyed(this.keyed);
      this.error = null;
    } catch (e) {
      this.error = e instanceof Error ? `Microphone: ${e.message}` : 'Microphone unavailable';
      // Playback can still work without a mic.
    }
  }

  stop(): void {
    this.mic?.getTracks().forEach((t) => t.stop());
    this.mic = null;
    this.capture = null;
    this.player = null;
    void this.ctx?.close();
    this.ctx = null;
  }

  setKeyed(keyed: boolean): void {
    this.keyed = keyed;
    this.capture?.port.postMessage({ keyed });
    // Half duplex: keying cuts ATC off immediately.
    if (keyed) this.player?.port.postMessage({ type: 'stop' });
  }

  play(itemId: string, pcm16: Int16Array): void {
    if (this.keyed) return;
    void this.ctx?.resume();
    this.player?.port.postMessage({ type: 'chunk', itemId, pcm16 }, [pcm16.buffer]);
  }
}

/** Offline mock voice: OS text-to-speech for ATC transcript lines. */
export function speak(text: string): void {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  window.speechSynthesis.speak(u);
}

export function stopSpeaking(): void {
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}
