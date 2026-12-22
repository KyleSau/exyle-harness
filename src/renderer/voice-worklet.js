'use strict';
/**
 * Runs on the browser's audio thread, for a voice conversation (voice.js).
 *
 * It takes the microphone's sound at the browser's own rate (44,100 or 48,000 samples a second as a rule),
 * brings it to the rate the voice service asked for (16,000 as a rule), and hands it to the page as 16-bit
 * samples in pieces of about a tenth of a second.
 *
 * Bringing the rate down: each sample sent is the average of the microphone samples that fall inside it, with
 * the position kept as a fraction, so rates that do not divide evenly stay in step. While muted the pieces
 * still go out, holding silence, so the service keeps its sense of time.
 */
class ExyleCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.step = sampleRate / (o.rate || 16000); // microphone samples for each sample sent
    this.size = Math.max(160, Math.round(((o.rate || 16000) * (o.ms || 100)) / 1000));
    this.out = new Int16Array(this.size);
    this.n = 0; // samples in the piece being filled
    this.sum = 0; // the microphone samples inside the sample being built, added up
    this.had = 0; // and how many they are
    this.pos = 0; // how far into the sample being built, in microphone samples
    this.last = 0;
    this.muted = false;
    this.port.onmessage = (e) => {
      if (e.data && 'muted' in e.data) this.muted = Boolean(e.data.muted);
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += this.muted ? 0 : ch[i];
      this.had += 1;
      this.pos += 1;
      while (this.pos >= this.step) {
        this.pos -= this.step;
        if (this.had) {
          this.last = Math.max(-1, Math.min(1, this.sum / this.had));
          this.sum = 0;
          this.had = 0;
        }
        this.out[this.n++] = this.last < 0 ? this.last * 0x8000 : this.last * 0x7fff;
        if (this.n === this.size) {
          const full = this.out;
          this.port.postMessage(full.buffer, [full.buffer]);
          this.out = new Int16Array(this.size);
          this.n = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('exyle-capture', ExyleCapture);
