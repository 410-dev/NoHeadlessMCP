// Page opened by `nohead` when it starts a browser profile on demand: keeps the profile loaded, out of the way.
export {};
const ext: any = (globalThis as any).browser ?? (globalThis as any).chrome;
ext.windows.getCurrent().then((w: any) => ext.windows.update(w.id, { state: "minimized" })).catch(() => {});
