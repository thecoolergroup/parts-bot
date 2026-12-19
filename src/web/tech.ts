import { checksForRequest } from "../priceChecks.js";
// The technician's app: request list, chat with the bot, and each request's progress.

import type { Hono } from "hono";
import { html, raw } from "hono/html";
import { GREETING, chatMessages, chatRequestId, currentConversation, finishSentChat, nextParts, resetChat, sendChatMessage, type ChatDeps } from "../chat.js";
import { saveLocation, requestCode, type ChatMessage, type PartsRequest, type Person, activeApprovers, getPerson, getRequest } from "../db.js";
import { type SavedMedia, MEDIA_TYPES, baseType, saveMedia } from "../media.js";
import { cancelRequest, requestOptions } from "../requests.js";
import { transcriptionEnabled } from "../transcribe.js";
import { type Body, decisionBanner, liveUpdateScript, localTime, optionsBlock, page, updateSignature, partBlock, statusPill, timelineBlock, warrantyBlock } from "./layout.js";

export type AppEnv = { Variables: { person: Person } };

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const mediaUrl = (file: string) => `/media/${encodeURIComponent(file)}`;

function messageJson(m: ChatMessage) {
  return { id: m.id, role: m.role, text: m.text, photos: (JSON.parse(m.photos_json) as string[]).map(mediaUrl), request_id: m.request_id };
}

function messageBubble(m: ChatMessage): Body {
  const j = messageJson(m);
  return html`<div class="msg ${m.role}">
    ${j.photos.map((u) => html`<a href="${u}"><img src="${u}" alt="photo" /></a>`)}
    ${m.text ? html`<div>${raw(escapeWithBreaks(m.text))}</div>` : ""}
    ${m.request_id ? html`<a class="button small" href="/app/requests/${m.request_id}">Open request #${requestCode(m.request_id)}</a>` : ""}
  </div>`;
}

function requestCard(r: PartsRequest): Body {
  const best = requestOptions(r)[0];
  return html`<div class="card reqcard">
    <a class="cardlink" href="/app/requests/${r.id}">
      <div class="top"><strong>${r.part_description}</strong>${statusPill(r.status)}</div>
      <div class="muted">#${requestCode(r.id)} · ${r.job_label || "no job given"} · ${localTime(r.created_at)}</div>
      ${best && r.status !== "denied" && r.status !== "cancelled" ? html`<div class="muted">Best: ${best.name}</div>` : ""}
    </a>
    <div class="row cardlinks">
      <a class="button small light" href="/app/requests/${r.id}">Details</a>
      <a class="button small light" href="/app/requests/${r.id}/chat">💬 Chat</a>
    </div>
  </div>`;
}

const CHAT_SCRIPT = `
(function(){
  var thread = document.getElementById('thread');
  var form = document.getElementById('chat-form');
  var input = document.getElementById('chat-text');
  var photoInput = document.getElementById('chat-photo');
  var preview = document.getElementById('preview');
  var sendBtn = document.getElementById('send');
  var micBtn = document.getElementById('mic');
  var pending = [];
  var lastId = Number(thread.dataset.last || 0);
  var busy = false;
  var sentRequest = false; // this chat became a request: anything typed after that belongs in a new one

  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function scroll(){ window.scrollTo(0, document.body.scrollHeight); }
  function add(m, before){
    if (m.id && m.id <= lastId) return;
    if (m.id) lastId = m.id;
    var so = document.getElementById('startover'); if (so && m.role === 'tech') so.hidden = false;
    var div = document.createElement('div');
    div.className = 'msg ' + m.role;
    var html = '';
    (m.photos || []).forEach(function(u){ html += '<a href="'+esc(u)+'"><img src="'+esc(u)+'" alt="photo"></a>'; });
    if (m.text) html += '<div>' + esc(m.text).replace(/\\n/g,'<br>') + '</div>';
    if (m.request_id) html += '<a class="button small" href="/app/requests/'+m.request_id+'">Open request #'+String(m.request_id-1).padStart(5,'0')+'</a>';
    div.innerHTML = html;
    var t = document.getElementById('typing');
    thread.insertBefore(div, before || (t && t.parentNode === thread ? t : null));
    scroll();
    return div;
  }
  function typing(on){
    var t = document.getElementById('typing');
    if (on && !t) { t = document.createElement('div'); t.id='typing'; t.className='msg bot'; t.innerHTML='<span class="dots">Working on it…</span>'; thread.appendChild(t); scroll(); }
    if (on && t) thread.appendChild(t);
    if (!on && t) t.remove();
  }

  // Shrink photos on the phone before upload: faster on a weak signal, and plenty sharp for a data plate.
  function shrink(file){
    return new Promise(function(resolve){
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function(){
        var max = 2048, w = img.naturalWidth, h = img.naturalHeight;
        var scale = Math.min(1, max / Math.max(w, h));
        var c = document.createElement('canvas');
        c.width = Math.round(w*scale); c.height = Math.round(h*scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob(function(b){ resolve(b || file); }, 'image/jpeg', 0.85);
      };
      img.onerror = function(){ URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  // A finished chat: show anything that was typed too late, so it can start the next request.
  var unsent = document.getElementById('unsent');
  if (unsent) {
    var left = sessionStorage.getItem('pb-unsent');
    if (left) {
      document.getElementById('unsent-text').textContent = left;
      unsent.querySelector('input[name=prefill]').value = left;
      unsent.hidden = false;
    }
    sessionStorage.removeItem('pb-unsent');
  }
  function keepUnsent(texts){
    var t = texts.filter(Boolean).join('\\n');
    if (t) sessionStorage.setItem('pb-unsent', t);
  }

  if (form) photoInput.onchange = function(){
    Array.prototype.forEach.call(photoInput.files, function(f){
      shrink(f).then(function(b){
        pending.push({blob:b, name:'photo.jpg'});
        var img = document.createElement('img'); img.src = URL.createObjectURL(b); preview.appendChild(img);
      });
    });
    photoInput.value = '';
  };

  // The phone's location goes with each message, so the office can work out drive times to supply houses.
  var locationNoted = false;
  function getLocation(){
    return new Promise(function(resolve){
      if (!navigator.geolocation) return resolve(null);
      var done = false;
      var timer = setTimeout(function(){ if (!done) { done = true; resolve(null); } }, 6000);
      navigator.geolocation.getCurrentPosition(function(p){
        if (done) return; done = true; clearTimeout(timer);
        resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy });
      }, function(err){
        if (done) return; done = true; clearTimeout(timer);
        if (err.code === 1 && !locationNoted && !localStorage.getItem('pb-location-note')) {
          locationNoted = true; localStorage.setItem('pb-location-note', '1');
          add({ role:'status', text:'Location is off for this app. Turn it on in your phone settings so the office can find the closest supply house.' });
        }
        resolve(null);
      }, { enableHighAccuracy: false, maximumAge: 120000, timeout: 5000 });
    });
  }

  // Messages sent while the bot is answering wait here, then go together so it reads them all at once.
  var outbox = [];
  function send(extra){
    var text = input.value.trim();
    if (sentRequest) { keepUnsent([text]); location.reload(); return; }
    if (!text && pending.length === 0 && !extra) return;
    var files = pending.slice();
    if (extra) files.push(extra);
    var bubble = add({ role:'tech', text: extra ? (text || '🎤 Voice note') : text, photos: pending.map(function(p){ return URL.createObjectURL(p.blob); }) });
    input.value = ''; fit(); pending = []; preview.innerHTML = '';
    outbox.push({ text: text, files: files, bubble: bubble });
    if (!busy) next();
  }

  function next(){
    var batch = outbox.splice(0, outbox.length);
    if (batch.length === 0) { busy = false; typing(false); return; }
    busy = true; typing(true);
    var fd = new FormData();
    fd.append('text', batch.map(function(b){ return b.text; }).filter(Boolean).join('\\n'));
    batch.forEach(function(b){ b.files.forEach(function(f){ fd.append('files', f.blob, f.name); }); });
    getLocation().then(function(loc){
      if (loc) { fd.append('lat', loc.lat); fd.append('lng', loc.lng); fd.append('accuracy', loc.accuracy); }
      return fetch('/app/chat/send', { method:'POST', body: fd });
    }).then(function(r){
      if (!r.ok) throw new Error('send failed');
      return r.json();
    }).then(function(data){
      if (data.closed) {
        // The chat on screen was already sent: keep the words for a new request.
        keepUnsent(batch.map(function(b){ return b.text; }).concat(outbox.map(function(b){ return b.text; })));
        outbox.length = 0; sentRequest = true; location.reload(); return;
      }
      // Replace the bubbles with what the server saved, keeping newer waiting messages below the reply.
      batch.forEach(function(b){ b.bubble.remove(); });
      var anchor = outbox.length ? outbox[0].bubble : null;
      data.messages.forEach(function(m){ add(m, anchor); });
      if (data.requestId) {
        // Request sent: this chat is finished. Show the "New request" buttons.
        sentRequest = true;
        keepUnsent(outbox.map(function(b){ return b.text; }));
        outbox.length = 0;
        setTimeout(function(){ location.reload(); }, 2500);
      }
    }).catch(function(){
      add({role:'bot', text:'That didn\\'t send. Check your signal and try again.'}, outbox.length ? outbox[0].bubble : null);
    }).finally(next);
  }

  // The box grows with what's typed (or pre-filled for the next part), up to a few lines.
  function fit(){ input.style.height = 'auto'; input.style.height = Math.min(120, Math.max(44, input.scrollHeight + 2)) + 'px'; }
  if (input) { input.addEventListener('input', fit); if (input.value) fit(); }
  if (form) form.onsubmit = function(e){ e.preventDefault(); send(); };
  if (input) input.addEventListener('keydown', function(e){ if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 700) { e.preventDefault(); send(); } });

  // Voice notes (only when speech-to-text is set up on the server).
  if (micBtn) {
    var rec = null, chunks = [];
    micBtn.onclick = function(){
      if (rec && rec.state === 'recording') { rec.stop(); return; }
      if (!navigator.mediaDevices || !window.MediaRecorder) { alert('Voice notes are not supported on this phone. Use the keyboard microphone instead.'); return; }
      navigator.mediaDevices.getUserMedia({audio:true}).then(function(stream){
        var type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mp4';
        rec = new MediaRecorder(stream, {mimeType:type}); chunks = [];
        rec.ondataavailable = function(e){ if (e.data.size) chunks.push(e.data); };
        rec.onstop = function(){
          stream.getTracks().forEach(function(t){ t.stop(); });
          micBtn.classList.remove('red'); micBtn.textContent = '🎤';
          var blob = new Blob(chunks, {type:type});
          send({blob:blob, name: type === 'audio/webm' ? 'voice.webm' : 'voice.m4a'});
        };
        rec.start();
        micBtn.classList.add('red'); micBtn.textContent = '■ Stop';
      }).catch(function(){ alert('Microphone permission is needed for voice notes.'); });
    };
  }

  // Approval news arrives while the chat is open.
  setInterval(function(){
    if (busy || document.hidden) return;
    fetch('/app/chat/messages?after=' + lastId).then(function(r){ return r.ok ? r.json() : {messages:[]}; }).then(function(d){ d.messages.forEach(add); });
  }, 15000);
  scroll();
})();
`;

const CHAT_STYLE = `
#thread{display:flex;flex-direction:column;gap:8px;padding-bottom:150px}
body:has(#composer.done) #thread{padding-bottom:0}
.msg{max-width:85%;padding:10px 12px;border-radius:16px;line-height:1.35;word-wrap:break-word}
.msg.tech{align-self:flex-end;background:#123b5c;color:#fff;border-bottom-right-radius:4px}
.msg.bot{align-self:flex-start;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.08);border-bottom-left-radius:4px}
.msg.status{align-self:center;background:#e7f3ec;color:#11633a;font-size:14px;text-align:center;max-width:95%}
.msg img{max-width:180px;max-height:180px;border-radius:10px;display:block;margin-bottom:6px}
.msg .button{margin-top:6px}
#composer{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #e3e6ea;padding:8px 8px calc(8px + env(safe-area-inset-bottom))}
#composer .inner{max-width:640px;margin:0 auto}
#composer.done{position:static;margin-top:16px;border:2px solid #1d7a46;border-radius:12px;padding:14px}
#composer.done .big{display:block;width:100%;margin-top:8px;padding:14px;font-size:17px;text-align:center;box-sizing:border-box}
.donehead{font-weight:700;color:#11633a;font-size:17px}
.newreq{margin:0}
.chatbar{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}
.chatbar form{margin:0}
#composer .row{flex-wrap:nowrap}
#chat-text{flex:1;resize:none;height:44px;max-height:120px}
#preview img{height:56px;border-radius:6px;margin:0 4px 6px 0}
.iconbtn{padding:10px 12px;min-width:44px}
label.iconbtn{background:#e7edf3;color:#123b5c;border-radius:8px;cursor:pointer;font-size:18px}
`;

export function registerTech(app: Hono<AppEnv>, deps: ChatDeps): void {
  const { db } = deps;

  app.get("/app", (c) => {
    const person = c.get("person");
    const rows = db.prepare("SELECT * FROM requests WHERE tech_id = ? ORDER BY id DESC LIMIT 30").all(person.id) as PartsRequest[];
    const active = rows.filter((r) => r.status === "pending" || ((r.status === "approved" || r.status === "direct") && isRecent(r)));
    const older = rows.filter((r) => !active.includes(r));
    return c.html(
      page(
        "My requests",
        html`<div id="notify-box" style="display:none"></div>
          <a class="button big" href="/app/chat/new">+ New request</a>
          <h3>${active.length ? "Active" : ""}</h3>
          ${active.map(requestCard)}
          ${older.length ? html`<h3>Earlier</h3>${older.map(requestCard)}` : ""}
          ${rows.length === 0 ? html`<p class="muted">No requests yet. Tap "New request" and tell the bot what part you need.</p>` : ""}`,
        { person, area: "tech", narrow: true },
      ),
    );
  });

  // "New request" from the menu or the home screen: a chat that was already sent is closed, one in progress carries on.
  app.get("/app/chat/new", (c) => {
    finishSentChat(db, c.get("person"));
    return c.redirect("/app/chat");
  });

  app.get("/app/chat", (c) => {
    const person = c.get("person");
    const conversation = currentConversation(db, person);
    const messages = conversation ? chatMessages(db, conversation.id) : [];
    const lastId = messages.at(-1)?.id ?? 0;
    const finished = conversation?.status === "submitted";
    const sentId = finished && conversation ? chatRequestId(db, conversation.id) : undefined;
    const sentReq = sentId ? getRequest(db, sentId) : undefined;
    // Offer each other part as its own request, with the same job so the tech doesn't retype it.
    const others = (finished ? nextParts(conversation) : []).map((p) => ({
      part: p,
      prefill: sentReq?.job_label && !/^(unknown|not given)?$/i.test(sentReq.job_label) ? `${p} for ${sentReq.job_label}` : p,
    }));
    const prefill = (c.req.query("text") ?? "").slice(0, 500);
    const newRequestForm = (label: string, cls: string, text = "") =>
      html`<form method="post" action="/app/chat/reset" class="newreq"><input type="hidden" name="prefill" value="${text}" /><button class="${cls}">${label}</button></form>`;
    return c.html(
      page(
        finished ? `Request #${sentId ? requestCode(sentId) : ""} sent` : "New request",
        html`${finished
            ? ""
            : html`<div class="chatbar">
                <span class="muted">One part per request.${messages.length ? "" : " Each new part gets its own chat."}</span>
                <form id="startover" method="post" action="/app/chat/reset" ${messages.length ? "" : "hidden"} onsubmit="return confirm('Start over? This chat hasn\'t been sent yet and will be cleared.')"><button class="light small">Start over</button></form>
              </div>`}
          <div id="thread" data-last="${lastId}">
            <div class="msg bot">${GREETING}</div>
            ${messages.map(messageBubble)}
          </div>
          ${finished
            ? html`<div id="composer" class="done">
                <div class="inner">
                  <div class="donehead">✓ Request${sentId ? ` #${requestCode(sentId)}` : ""} sent. This chat is finished.</div>
                  <div class="muted">Approval news still shows up here and on the request page. For another part, start a new request.</div>
                  <div id="unsent" hidden>
                    <div class="muted" style="margin-top:8px">Not sent (this chat was already finished): <strong id="unsent-text"></strong></div>
                    ${newRequestForm("+ New request with this message", "green big", "")}
                  </div>
                  ${others.map((o) => newRequestForm(`+ New request: ${o.part}`, "green big", o.prefill))}
                  ${newRequestForm(others.length ? "+ New request for another part" : "+ New request", others.length ? "light big" : "green big")}
                  ${sentId ? html`<a class="button light big" href="/app/requests/${sentId}">Open request #${requestCode(sentId)}</a>` : ""}
                </div>
              </div>`
            : html`<div id="composer">
                <div class="inner">
                  <div id="preview"></div>
                  <form id="chat-form" class="row">
                    <label class="iconbtn" title="Add photo">📷<input id="chat-photo" type="file" accept="image/*" multiple hidden /></label>
                    ${transcriptionEnabled() || deps.transcribeFn ? html`<button type="button" id="mic" class="iconbtn light" title="Voice note">🎤</button>` : ""}
                    <textarea id="chat-text" placeholder="Part and specs…" rows="1">${prefill}</textarea>
                    <button id="send" class="iconbtn">Send</button>
                  </form>
                </div>
              </div>`}
          <script>${raw(CHAT_SCRIPT)}</script>`,
        { person, area: "tech", narrow: true, head: html`<style>${raw(CHAT_STYLE)}</style>` },
      ),
    );
  });

  app.post("/app/chat/send", async (c) => {
    const person = c.get("person");
    if (!person.is_tech) return c.json({ error: "Only technicians can request parts." }, 403);
    const form = await c.req.parseBody({ all: true });
    const text = typeof form.text === "string" ? form.text.slice(0, 4000) : "";
    const files = ([] as unknown[]).concat(form.files ?? []).filter((f): f is File => f instanceof File);
    const media: SavedMedia[] = [];
    for (const file of files.slice(0, 6)) {
      const type = baseType(file.type);
      if (!Object.values(MEDIA_TYPES).includes(type) || file.size > MAX_UPLOAD_BYTES) continue;
      media.push(saveMedia(Buffer.from(await file.arrayBuffer()), type));
    }
    if (!text.trim() && media.length === 0) return c.json({ error: "Empty message" }, 400);
    if (form.lat !== undefined) saveLocation(db, person.id, Number(form.lat), Number(form.lng), Number(form.accuracy));
    const result = await sendChatMessage(deps, person, { text, media });
    return c.json({ messages: result.messages.map(messageJson), requestId: result.requestId ?? null, closed: result.closed ?? false });
  });

  app.get("/app/chat/messages", (c) => {
    const person = c.get("person");
    const conversation = currentConversation(db, person);
    const after = Number(c.req.query("after") ?? 0) || 0;
    const messages = conversation ? chatMessages(db, conversation.id, after) : [];
    return c.json({ messages: messages.map(messageJson) });
  });

  app.post("/app/chat/reset", async (c) => {
    resetChat(db, c.get("person"));
    const form = await c.req.parseBody();
    const prefill = typeof form.prefill === "string" ? form.prefill.trim().slice(0, 500) : "";
    return c.redirect(prefill ? `/app/chat?text=${encodeURIComponent(prefill)}` : "/app/chat");
  });

  app.get("/app/requests/:id{[0-9]+}", (c) => {
    const person = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req || (req.tech_id !== person.id && !person.is_admin)) return c.text("Not found", 404);
    const tech = getPerson(db, req.tech_id);
    const decidedBy = req.decided_by ? getPerson(db, req.decided_by) : undefined;
    const checks = checksForRequest(db, req.id);
    return c.html(
      page(
        `Request #${requestCode(req.id)}`,
        html`<div id="notify-box" style="display:none"></div>
          ${decisionBanner(req, decidedBy, activeApprovers(db))}
          <a class="button light" style="display:block;text-align:center;margin-bottom:12px" href="/app/requests/${req.id}/chat">💬 View the chat for this part</a>
          ${timelineBlock(req, tech, decidedBy, activeApprovers(db))}
          ${optionsBlock(req, checks)}
          ${warrantyBlock(req)}
          ${partBlock(req, mediaUrl)}
          ${req.status === "pending" && req.tech_id === person.id
            ? html`<form method="post" action="/app/requests/${req.id}/cancel" onsubmit="return confirm('Cancel request #${requestCode(req.id)}?')">
                <button class="light">Cancel this request</button>
              </form>`
            : ""}
          ${liveUpdateScript(req, checks)}`,
        { person, area: "tech", narrow: true },
      ),
    );
  });

  // The chat a request came from, read-only: each part's conversation stays findable.
  app.get("/app/requests/:id{[0-9]+}/chat", (c) => {
    const person = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req || (req.tech_id !== person.id && !person.is_admin)) return c.text("Not found", 404);
    const messages = chatMessages(db, req.conversation_id);
    const tech = getPerson(db, req.tech_id);
    return c.html(
      page(
        `Chat for #${requestCode(req.id)}`,
        html`<div class="card">
            <div class="item-head"><strong>#${requestCode(req.id)} · ${req.part_description}</strong>${statusPill(req.status)}</div>
            <div class="muted">${tech && tech.id !== person.id ? `${tech.name} · ` : ""}${req.job_label || "no job given"} · ${localTime(req.created_at)}</div>
          </div>
          <div id="thread">
            <div class="msg bot">${GREETING}</div>
            ${messages.map(messageBubble)}
          </div>
          <div id="composer" class="done">
            <div class="inner">
              <div class="donehead">This chat is finished.</div>
              <div class="muted">It's kept here for reference. For another part, start a new request.</div>
              ${req.tech_id === person.id
                ? html`<form method="post" action="/app/chat/reset" class="newreq"><button class="green big">+ New request</button></form>`
                : ""}
              <a class="button light big" href="/app/requests/${req.id}">Back to request #${requestCode(req.id)}</a>
            </div>
          </div>`,
        { person, area: "tech", narrow: true, head: html`<style>${raw(CHAT_STYLE)}</style>` },
      ),
    );
  });

  app.get("/app/requests/:id{[0-9]+}/status.json", (c) => {
    const person = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req || (req.tech_id !== person.id && !person.is_admin)) return c.json({ error: "not found" }, 404);
    return c.json({ status: req.status, decided_at: req.decided_at, signature: updateSignature(req, checksForRequest(db, req.id)) });
  });

  app.post("/app/requests/:id{[0-9]+}/cancel", async (c) => {
    const id = Number(c.req.param("id"));
    await cancelRequest({ db, notifier: deps.notifier }, id, c.get("person"));
    return c.redirect(`/app/requests/${id}`);
  });
}

function isRecent(r: PartsRequest): boolean {
  const at = Date.parse(`${(r.decided_at ?? r.created_at).replace(" ", "T")}Z`);
  return Date.now() - at < 2 * 86_400_000;
}

function escapeWithBreaks(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\n/g, "<br />");
}
