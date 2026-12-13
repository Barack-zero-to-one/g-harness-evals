export class RingBuffer {
  private buf: Uint8Array;
  private head = 0;
  private tail = 0;

  constructor(readonly capacity = 256) {
    this.buf = new Uint8Array(capacity);
  }

  write(data: Uint8Array): number {
    let written = 0;
    for (const byte of data) {
      const next = (this.tail + 1) % this.capacity;
      if (next === this.head) break;
      this.buf[this.tail] = byte;
      this.tail = next;
      written++;
    }
    return written;
  }

  read(maxLen: number): Uint8Array {
    const out: number[] = [];
    while (out.length < maxLen && this.head !== this.tail) {
      out.push(this.buf[this.head]!);
      this.head = (this.head + 1) % this.capacity;
    }
    return new Uint8Array(out);
  }

  size(): number {
    return (this.tail - this.head + this.capacity) % this.capacity;
  }
}
