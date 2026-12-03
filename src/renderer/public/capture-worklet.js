// Mic capture: Float32 at the context rate (24 kHz) → PCM16 chunks of ~40 ms.
// Only forwards audio while `keyed` is true; nothing leaves the worklet otherwise.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.keyed = false;
    this.chunk = new Int16Array(960);
    this.fill = 0;
    this.port.onmessage = (e) => {
      if (typeof e.data?.keyed === 'boolean') {
        this.keyed = e.data.keyed;
        if (!this.keyed && this.fill > 0) this.flush();
      }
    };
  }

  flush() {
    this.port.postMessage(this.chunk.slice(0, this.fill));
    this.fill = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !this.keyed) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.chunk[this.fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.fill === this.chunk.length) this.flush();
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
