const sampleInterval = 1000;
const warmup = 2500;
const staleTime = 8000;
const halfLife = 6000;

class DownloadEstimate {
  constructor() { this.reset(); }

  reset() {
    this.sample = null;
    this.firstAt = 0;
    this.lastAt = 0;
    this.lastBytes = 0;
    this.rate = 0;
  }

  update(bytes, total, time = performance.now(), clock = Date.now()) {
    if (!Number.isFinite(bytes) || bytes < 0) return {};
    if (!this.sample || bytes < this.lastBytes || time - this.lastAt >= staleTime) {
      this.reset();
      this.sample = { bytes, time };
      this.firstAt = time;
      this.lastAt = time;
      this.lastBytes = bytes;
      return {};
    }

    if (bytes > this.lastBytes) {
      this.lastBytes = bytes;
      this.lastAt = time;
      const interval = time - this.sample.time;
      if (interval >= sampleInterval) {
        const measured = 1000 * (bytes - this.sample.bytes) / interval;
        const weight = 1 - 2 ** (-interval / halfLife);
        this.rate = this.rate ? this.rate + weight * (measured - this.rate) : measured;
        this.sample = { bytes, time };
      }
    }

    if (time - this.firstAt < warmup || this.rate <= 0) return {};
    const remaining = Number.isFinite(total) && total > bytes ? Math.ceil((total - bytes) / this.rate) : null;
    return { rate: this.rate, eta: remaining, validUntil: clock + staleTime - (time - this.lastAt) };
  }
}

module.exports = { DownloadEstimate };
