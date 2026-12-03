// Confirm window of a BrowserTwin site rule. An extension page: page scripts and agent CDP cannot reach
// it. Approve needs a real click (no default button; Enter does nothing, Escape denies), enabled after a short delay
// so a key press or click meant for another window does not answer.
(() => {
  let req = {};
  try {
    req = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  } catch {}
  const ko = /^ko/i.test(navigator.language || "");
  const T = ko
    ? { title: "에이전트 작업 확인", sub: "사용자 규칙에 따라 이 작업은 승인이 필요합니다.", rules: "규칙 변경 확인", rulesSub: "규칙을 느슨하게 하는 변경은 승인이 필요합니다.", site: "사이트", action: "작업", target: "대상", reason: "이유", approve: "승인", deny: "거부", left: (s) => `${s}초 뒤 자동 거부` }
    : { title: "Confirm agent action", sub: "Your rule for this site asks before this action.", rules: "Confirm rule change", rulesSub: "Loosening a rule needs your approval.", site: "Site", action: "Action", target: "Target", reason: "Why", approve: "Approve", deny: "Deny", left: (s) => `Denied automatically in ${s} s` };
  const isRules = req.action === "rule change";
  const $ = (id) => document.getElementById(id);
  $("title").textContent = isRules ? T.rules : T.title;
  $("sub").textContent = isRules ? T.rulesSub : T.sub;
  $("lSite").textContent = T.site;
  $("lAction").textContent = T.action;
  $("lTarget").textContent = T.target;
  $("lReason").textContent = T.reason;
  $("site").textContent = String(req.site || "");
  $("action").textContent = String(req.action || "");
  $("target").textContent = String(req.target || "");
  $("reason").textContent = String(req.reason || "");
  $("approve").textContent = T.approve;
  $("deny").textContent = T.deny;
  let sent = false;
  const answer = (a) => {
    if (sent) return;
    sent = true;
    chrome.runtime.sendMessage({ wwt: "confirm", id: req.id, answer: a });
  };
  $("deny").addEventListener("click", (e) => e.isTrusted && answer("deny"));
  let ready = false;
  $("approve").addEventListener("click", (e) => e.isTrusted && ready && answer("approve"));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") answer("deny");
    if (e.key === "Enter") e.preventDefault();
  });
  setTimeout(() => {
    ready = true;
    $("approve").classList.remove("wait");
    $("approve").removeAttribute("aria-disabled");
  }, 700);
  const end = Date.now() + (Number(req.timeoutMs) || 60000);
  const tick = () => {
    const s = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    $("left").textContent = T.left(s);
    if (s > 0) setTimeout(tick, 500);
  };
  tick();
})();
