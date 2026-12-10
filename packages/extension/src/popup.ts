const api: any = (globalThis as any).browser ?? (globalThis as any).chrome;
async function render() {
  const s = await api.runtime.sendMessage({ type: "status" });
  const $ = (id: string) => document.getElementById(id)!;
  $("conn").innerHTML = `<span class="dot" style="background:${s.connected ? "#16a34a" : "#9ca3af"}"></span>${s.connected ? "Connected to native host" : "Native host not connected"} <small>(${s.browser} v${s.version})</small>`;
  $("sessions").textContent = `Agent tabs: ${s.ownedTabs} · sessions: ${s.sessions.join(", ") || "-"}`;
  const btn = $("grant") as HTMLButtonElement;
  if (!s.tab) { btn.style.display = "none"; return; }
  $("tab").innerHTML = `<small>This tab: ${s.tab.owner ? "owned by " + s.tab.owner : s.tab.granted ? "granted to agents" : "not shared"}</small>`;
  btn.style.display = s.tab.owner ? "none" : "";
  btn.textContent = s.tab.granted ? "Revoke agent access to this tab" : "Allow agents to use this tab";
  btn.onclick = async () => { await api.runtime.sendMessage({ type: "grant", tabId: s.tab.id, grant: !s.tab.granted }); render(); };
}
document.getElementById("release")!.onclick = async () => { await api.runtime.sendMessage({ type: "release-all" }); render(); };
render();
