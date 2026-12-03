import type { AiSettings, AiStatus, TranscriptEntry, UsageSummary } from '../../../shared/ipc';
import { Radio, speak, stopSpeaking } from './audio/radio';

/** AI radio state for the renderer: status, transcript, PTT and audio. */
class CommsState {
  status = $state<AiStatus | null>(null);
  settings = $state<AiSettings | null>(null);
  transcript = $state<TranscriptEntry[]>([]);
  log = $state<string[]>([]);
  usage = $state<UsageSummary | null>(null);
  appKeyed = $state(false);
  micError = $state<string | null>(null);
  private readonly radio = new Radio();
  private audioOpen = false;

  init(): () => void {
    void window.atc.getAiStatus().then((s) => this.onStatus(s));
    void window.atc.getAiSettings().then((s) => (this.settings = s));
    void window.atc.getTranscript().then((t) => (this.transcript = t));
    const offs = [
      window.atc.onAiStatus((s) => {
        this.onStatus(s);
      }),
      window.atc.onTranscript((t) => {
        this.onTranscript(t);
      }),
      window.atc.onAtcAudio((a) => {
        this.radio.play(a.itemId, a.pcm16);
      }),
      window.atc.onAiLog((line) => {
        this.log = [`${new Date().toLocaleTimeString()} ${line}`, ...this.log].slice(0, 200);
      }),
    ];
    const down = (e: KeyboardEvent): void => this.key(e, true);
    const up = (e: KeyboardEvent): void => this.key(e, false);
    const blur = (): void => this.setAppPtt(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      offs.forEach((off) => off());
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      this.radio.stop();
    };
  }

  get connected(): boolean {
    return this.status?.conn.kind === 'ready';
  }

  get keyed(): boolean {
    return this.appKeyed || !!this.status?.keyed;
  }

  setAppPtt(active: boolean): void {
    if (this.appKeyed === active) return;
    this.appKeyed = active;
    this.radio.setKeyed(this.keyed);
    if (active) stopSpeaking();
    window.atc.aiPtt(active);
  }

  async refreshUsage(): Promise<void> {
    this.usage = await window.atc.getUsage();
  }

  async saveSettings(patch: Partial<AiSettings>): Promise<string | null> {
    const r = await window.atc.updateAiSettings(patch);
    if ('error' in r) return r.error;
    this.settings = r;
    return null;
  }

  private onStatus(s: AiStatus): void {
    this.status = s;
    this.radio.setKeyed(this.keyed);
    if (s.keyed) stopSpeaking();
    // Mic and audio graph only while connected to a real provider.
    const want = s.conn.kind === 'ready' && s.provider === 'openai';
    if (want && !this.audioOpen) {
      this.audioOpen = true;
      void this.radio.start().then(() => (this.micError = this.radio.error));
    } else if (!want && this.audioOpen) {
      this.audioOpen = false;
      this.radio.stop();
    }
  }

  private onTranscript(t: TranscriptEntry): void {
    const i = this.transcript.findIndex((x) => x.id === t.id);
    if (i >= 0) this.transcript[i] = t;
    else this.transcript = [...this.transcript, t].slice(-300);
    if (t.role === 'atc' && t.final && this.status?.provider === 'mock' && !this.keyed)
      speak(t.text);
  }

  private key(e: KeyboardEvent, down: boolean): void {
    const code = this.settings?.pttKey;
    if (!code || e.code !== code || !this.connected) return;
    const el = e.target as HTMLElement | null;
    if (
      el &&
      (el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        el.tagName === 'SELECT' ||
        el.isContentEditable)
    )
      return;
    e.preventDefault();
    if (down && e.repeat) return;
    this.setAppPtt(down);
  }
}

export const comms = new CommsState();
