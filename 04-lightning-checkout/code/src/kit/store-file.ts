// File-backed order store for Node: orders saved to one JSON file so a
// restart doesn't lose paid orders. Fine for one small shop; use a database
// beyond that.
//
// The shop server and the module 6 tools (`npm run reconcile`, `npm run refund`)
// can run at the same time. Every read goes to the file, and every change goes
// through update(): take a lock file, read the latest copy, change it, write
// it atomically (temp file, then rename), release the lock. So nobody writes
// back an old copy over someone else's change. The file is readable only by
// its owner.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Store } from "./checkout.ts";
import type { Order } from "./types.ts";

/** Where the orders file lives. One setting for the server and every tool. */
export function ordersFileFromEnv(env: Record<string, string | undefined> = process.env): string {
  return env.ORDERS_FILE || "data/orders.json";
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class OrderStore implements Store {
  private memory = new Map<string, Order>();
  constructor(private file?: string) {}

  private load(): Map<string, Order> {
    if (!this.file) return this.memory;
    const m = new Map<string, Order>();
    if (existsSync(this.file)) for (const o of JSON.parse(readFileSync(this.file, "utf8")) as Order[]) m.set(o.id, o);
    return m;
  }
  private save(orders: Map<string, Order>) {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...orders.values()], null, 1), { mode: 0o600 });
    renameSync(tmp, this.file); // atomic replace
  }
  /** Run `fn` while holding the lock file. A lock older than 10 s is treated
   *  as left behind by a crashed process and removed. */
  private locked<T>(fn: () => T): T {
    if (!this.file) return fn();
    mkdirSync(dirname(this.file), { recursive: true });
    const lock = this.file + ".lock";
    for (let waited = 0; ; waited += 20) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true });
        } catch {
          /* lock went away between checks */
        }
        if (waited > 5_000) throw new Error("orders file is busy; try again");
        sleep(20);
      }
    }
    try {
      return fn();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  get(id: string) {
    return this.load().get(id);
  }
  list() {
    return [...this.load().values()];
  }
  put(o: Order) {
    this.locked(() => {
      const orders = this.load();
      orders.set(o.id, o);
      this.save(orders);
    });
  }
  update(id: string, fn: (latest: Order) => void): Order | undefined {
    return this.locked(() => {
      const orders = this.load();
      const o = orders.get(id);
      if (!o) return undefined;
      fn(o); // may throw: then nothing is written
      this.save(orders);
      return o;
    });
  }
}
