/**
 * AudioWorkletProcessor that collects mono Float32 PCM samples in 4096-sample
 * chunks (~85ms @ 48kHz) on the dedicated audio thread with zero main-thread
 * jank and zero deprecation warnings.
 */

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = 4096;
    this._buffer = new Float32Array(this._chunkSize);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel || channel.length === 0) return true;

    let readPos = 0;
    while (readPos < channel.length) {
      const remaining = this._chunkSize - this._offset;
      const toCopy = Math.min(remaining, channel.length - readPos);
      this._buffer.set(channel.subarray(readPos, readPos + toCopy), this._offset);
      this._offset += toCopy;
      readPos += toCopy;

      if (this._offset >= this._chunkSize) {
        const out = this._buffer;
        this.port.postMessage(out, [out.buffer]);
        this._buffer = new Float32Array(this._chunkSize);
        this._offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
