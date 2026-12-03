// BrowserTwin companion — toolbar panel (extension page, nothing in the web page).
// Shows the Space of the current window and offers take over / stop / hand back.
"use strict";

const TEXT = {
  ko: { agent: "에이전트가 조작 중", user: "사용자가 조작 중", attention: "에이전트가 기다리는 중 — 확인이 필요합니다", none: "BrowserTwin 작업 창이 아닙니다", take: "넘겨받기", stop: "중지", give: "에이전트에게 돌려주기", task: "작업" },
  en: { agent: "Agent is in control", user: "You are in control", attention: "The agent is waiting for you", none: "Not a BrowserTwin task window", take: "Take over", stop: "Stop", give: "Hand back to agent", task: "Task" },
};

const $ = (id) => document.getElementById(id);

async function load() {
  const st = await chrome.runtime.sendMessage({ wwt: "panel", q: "status" }).catch(() => null);
  const lang = (st && st.lang) || (navigator.language.startsWith("ko") ? "ko" : "en");
  const t = TEXT[lang] || TEXT.en;
  const mode = st && st.mode;
  $("w").className = "wrap " + (mode || "");
  // Same picture as the toolbar icon: the card in front is whoever is in control.
  $("icon").src = `icons/svg/${st && st.attention ? "attention" : mode || "idle"}.svg`;
  $("title").textContent = st && st.title ? st.title : mode ? t.task : t.none;
  $("status").textContent = mode === "agent" ? t.agent : mode === "user" ? (st.attention ? t.attention : t.user) : "";
  $("label").textContent = (st && st.label) || "";
  $("label").classList.toggle("hidden", !(st && st.label) || mode !== "agent");
  $("take").textContent = t.take;
  $("stop").textContent = t.stop;
  $("give").textContent = t.give;
  $("take").classList.toggle("hidden", mode !== "agent");
  $("stop").classList.toggle("hidden", mode !== "agent");
  $("give").classList.toggle("hidden", mode !== "user");
}

for (const [id, action] of [["take", "takeOver"], ["stop", "stop"], ["give", "giveBack"]]) {
  $(id).addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ wwt: "panel", action }).catch(() => {});
    window.close();
  });
}

void load();
