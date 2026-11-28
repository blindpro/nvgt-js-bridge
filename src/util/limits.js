export class TokenBucket {
  constructor(ratePerSecond, burst = ratePerSecond) {
    this.rate = Math.max(1, ratePerSecond);
    this.capacity = Math.max(1, burst);
    this.tokens = this.capacity;
    this.last = Date.now();
  }

  refill(now = Date.now()) {
    const elapsed = (now - this.last) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.rate);
      this.last = now;
    }
  }

  take(amount = 1, now = Date.now()) {
    this.refill(now);
    if (this.tokens >= amount) {
      this.tokens -= amount;
      return true;
    }
    return false;
  }
}
