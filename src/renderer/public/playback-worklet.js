// ATC playback queue: PCM16 24 kHz chunks tagged with their item id.
// Reports samples actually played per item so main can truncate precisely
// when the pilot keys over ATC (OPENAI_INTEGRATION §4).
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = []; // { itemId, data: Float32Array, pos }
    this.itemId = null;
    this.played = 0;
    this.playing = false;
    this.sinceReport = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'chunk') {
        const f = new Float32Array(m.pcm16.length);
        for (let i = 0; i < f.length; i++) f[i] = m.pcm16[i] / 0x8000;
        this.queue.push({ itemId: m.itemId, data: f, pos: 0 });
      } else if (m.type === 'stop') {
        this.queue = [];
        this.report(true);
        this.playing = false;
      }
    };
  }

  report(force) {
    this.port.postMessage({
      itemId: this.itemId,
      playedSamples: this.played,
      playing: this.playing,
      force,
    });
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    let i = 0;
    while (i < out.length && this.queue.length) {
      const q = this.queue[0];
      if (q.itemId !== this.itemId) {
        this.itemId = q.itemId;
        this.played = 0;
      }
      const n = Math.min(out.length - i, q.data.length - q.pos);
      out.set(q.data.subarray(q.pos, q.pos + n), i);
      q.pos += n;
      i += n;
      this.played += n;
      if (q.pos >= q.data.length) this.queue.shift();
    }
    out.fill(0, i);
    const nowPlaying = i > 0;
    if (nowPlaying !== this.playing) {
      this.playing = nowPlaying;
      this.report(true);
    } else if (nowPlaying && (this.sinceReport += out.length) >= 2400) {
      this.sinceReport = 0;
      this.report(false); // ~100 ms
    }
    return true;
  }
}
registerProcessor('playback-processor', PlaybackProcessor);
