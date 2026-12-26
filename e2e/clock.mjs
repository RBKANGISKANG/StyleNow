// Loaded into the test server (NODE_OPTIONS=--import): lets a test move "now" forward,
// so a no-show or an eight-week break can be checked without waiting for it.
import { readFileSync } from 'node:fs';
const Real = Date;
let offset = 0;
const read = () => {
  try {
    offset = Number(readFileSync(process.env.E2E_CLOCK_FILE, 'utf8')) || 0;
  } catch {
    /* no file yet: real time */
  }
};
if (process.env.E2E_CLOCK_FILE) {
  read();
  setInterval(read, 100).unref();
  globalThis.Date = class extends Real {
    constructor(...a) {
      if (a.length) super(...a);
      else super(Real.now() + offset);
    }
    static now() {
      return Real.now() + offset;
    }
    // Next.js wraps Date again and copies only a class's own functions
    static parse(v) {
      return Real.parse(v);
    }
    static UTC(...a) {
      return Real.UTC(...a);
    }
  };
}
