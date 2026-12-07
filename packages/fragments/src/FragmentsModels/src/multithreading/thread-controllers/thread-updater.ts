import type { FragmentsThread } from "../fragments-thread";

export class ThreadUpdater {
  private readonly _thread: FragmentsThread;
  private readonly _updateThreshold = 16;
  private _updateDelay = 128;
  private _running = false;
  private _isIdleWait = false;
  private _timeout: ReturnType<typeof setTimeout> | null = null;

  constructor(thread: FragmentsThread) {
    this._thread = thread;
  }

  // Starts the update loop if it is not already running. Idempotent. Called
  // when a model is registered so the loop resumes after it stopped itself
  // while idle. The loop is no longer started at construction time, so merely
  // importing the library (e.g. for an IFC conversion task) does not spin a
  // perpetual timer. See #234.
  start() {
    if (this._running) return;
    this._running = true;
    this.schedule(0);
  }

  // Stops the loop and clears any pending timer. Safe to call repeatedly.
  stop() {
    this._running = false;
    this._isIdleWait = false;
    if (this._timeout !== null) {
      clearTimeout(this._timeout);
      this._timeout = null;
    }
  }

  /**
   * Immediately wakes the loop if it is currently sleeping on its idle delay,
   * so incoming view updates start streaming without waiting up to _updateDelay.
   */
  wake() {
    if (!this._running || !this._isIdleWait || this._timeout === null) return;
    clearTimeout(this._timeout);
    this._timeout = null;
    this._isIdleWait = false;
    this.schedule(0);
  }

  setUpdateDelay(delay?: number) {
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
      return;
    }
    this._updateDelay = delay;
  }

  private schedule(delay: number) {
    this._isIdleWait = delay > 0;
    this._timeout = setTimeout(this._tick, delay);
  }

  private _tick = () => {
    this._timeout = null;
    this._isIdleWait = false;
    if (!this._running) return;
    // With no models there is nothing to drive, so stop instead of rescheduling
    // forever. start() brings the loop back when the next model is registered.
    if (this._thread.list.size === 0) {
      this._running = false;
      return;
    }
    const updated = this.updateAllModels();
    const delay = updated ? this._updateDelay : 0;
    this.schedule(delay);
  };

  // Offset into the model list where the next tick starts. Rotating the
  // start point keeps one model with a long-running cull pass from
  // eating the whole per-tick time budget every tick and starving the
  // other models on this worker.
  private _nextModelOffset = 0;

  private updateAllModels() {
    const start = performance.now();
    let isUpdated = true;
    const models = Array.from(this._thread.list.values());
    const offset = this._nextModelOffset % models.length;
    let processed = 0;
    for (; processed < models.length; processed++) {
      const model = models[(offset + processed) % models.length];
      let modelUpdated = true;
      try {
        modelUpdated = model.update(start);
      } catch (error) {
        // Contain the failure to this model: its current view completes with
        // the error instead of never finishing, and the others keep updating.
        console.error(error);
        model.failUpdate(error);
      }
      isUpdated = isUpdated && modelUpdated;
      const end = performance.now();
      const timePassed = end - start;
      if (timePassed > this._updateThreshold) {
        processed++;
        break;
      }
    }
    this._nextModelOffset = (offset + processed) % models.length;
    // Models we didn't reach this tick may still have pending work, so
    // don't let the loop back off to the idle delay based on a partial
    // sweep.
    if (processed < models.length) {
      isUpdated = false;
    }
    return isUpdated;
  }
}
