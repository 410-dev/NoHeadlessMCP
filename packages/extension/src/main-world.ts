// Runs in the page's MAIN world at document_start: records console output for page.console.
(() => {
  const w: any = window as any;
  if (w.__noheadConsole) return;
  const buf: any[] = [];
  Object.defineProperty(w, "__noheadConsole", { value: buf, enumerable: false });
  const fmt = (a: any) => {
    try {
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.stack || a.message;
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  };
  const push = (level: string, args: any[]) => {
    buf.push({ level, text: args.map(fmt).join(" ").slice(0, 4000), ts: Date.now() });
    if (buf.length > 1000) buf.splice(0, buf.length - 1000);
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = (console as any)[level];
    (console as any)[level] = function (...args: any[]) {
      push(level, args);
      return orig.apply(this, args);
    };
  }
  addEventListener("error", (e: any) => push("error", [`Uncaught ${e.message} (${e.filename}:${e.lineno})`]));
  addEventListener("unhandledrejection", (e: any) => push("error", ["Unhandled rejection:", e.reason]));
})();
