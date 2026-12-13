// Fanout writes one zip stream to several sinks: the visitor, a cache, a save
// target. A sink whose write fails is dropped. The stream stops when a
// required sink fails or none is left; onStop then stops the sources too.
export class Fanout {
  constructor({ onStop = () => {}, onKill = () => {} } = {}) {
    this.sinks = [];
    this.onStop = onStop;
    this.onKill = onKill;
    this.stoppedErr = null;
  }

  // w has write(u8). n counts the bytes w accepted.
  add(w, required) {
    const s = { w, required, n: 0, err: null, dead: false };
    this.sinks.push(s);
    return s;
  }

  // kill drops s; err says why. Safe to call more than once.
  kill(s, err) {
    if (s.dead) return;
    s.dead = true;
    s.err = err;
    this.onKill(s);
    if (!this.stoppedErr && (this.stoppedErr = this.stopped())) this.onStop(this.stoppedErr);
  }

  stopped() {
    let first = null;
    let live = 0;
    for (const s of this.sinks) {
      if (!s.dead) live++;
      else if (s.required) return s.err;
      else first ??= s.err;
    }
    return live === 0 ? (first ?? new Error('no sink left')) : null;
  }

  async write(u8) {
    await Promise.all(
      this.sinks
        .filter((s) => !s.dead)
        .map(async (s) => {
          try {
            await s.w.write(u8);
            if (!s.dead) s.n += u8.length;
          } catch (e) {
            this.kill(s, e);
          }
        }),
    );
    const err = this.stopped();
    if (err) throw err;
  }
}
