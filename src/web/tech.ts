// The technician's app: request list, chat with the bot, and each request's progress.

import type { Hono } from "hono";
import { html, raw } from "hono/html";
import { GREETING, chatMessages, currentConversation, resetChat, sendChatMessage, type ChatDeps } from "../chat.js";
import { requestCode, type ChatMessage, type PartsRequest, type Person, activeApprovers, getPerson, getRequest } from "../db.js";
import { type SavedMedia, MEDIA_TYPES, baseType, saveMedia } from "../media.js";
import { cancelRequest, requestOptions } from "../requests.js";
import { transcriptionEnabled } from "../transcribe.js";
import { type Body, localTime, optionsBlock, page, partBlock, statusPill, timelineBlock, warrantyBlock } from "./layout.js";

export type AppEnv = { Variables: { person: Person } };

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const mediaUrl = (file: string) => `/media/${encodeURIComponent(file)}`;

function messageJson(m: ChatMessage) {
  return { id: m.id, role: m.role, text: m.text, photos: (JSON.parse(m.photos_json) as string[]).map(mediaUrl), request_id: m.request_id };
}

function requestCard(r: PartsRequest): Body {
  const best = requestOptions(r)[0];
  return html`<a class="card reqcard" href="/app/requests/${r.id}">
    <div class="top"><strong>${r.part_description}</strong>${statusPill(r.status)}</div>
    <div class="muted">#${requestCode(r.id)} · ${r.job_label} · ${localTime(r.created_at)}</div>
    ${best && r.status !== "denied" && r.status !== "cancelled" ? html`<div class="muted">Best: ${best.name}</div>` : ""}
  </a>`;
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

  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function scroll(){ window.scrollTo(0, document.body.scrollHeight); }
  function add(m){
    if (m.id && m.id <= lastId) return;
    if (m.id) lastId = m.id;
    var div = document.createElement('div');
    div.className = 'msg ' + m.role;
    var html = '';
    (m.photos || []).forEach(function(u){ html += '<a href="'+esc(u)+'"><img src="'+esc(u)+'" alt="photo"></a>'; });
    if (m.text) html += '<div>' + esc(m.text).replace(/\\n/g,'<br>') + '</div>';
    if (m.request_id) html += '<a class="button small" href="/app/requests/'+m.request_id+'">Open request #'+String(m.request_id-1).padStart(5,'0')+'</a>';
    div.innerHTML = html;
    thread.appendChild(div);
    scroll();
  }
  function typing(on){
    var t = document.getElementById('typing');
    if (on && !t) { t = document.createElement('div'); t.id='typing'; t.className='msg bot'; t.innerHTML='<span class="dots">Working on it…</span>'; thread.appendChild(t); scroll(); }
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

  photoInput.onchange = function(){
    Array.prototype.forEach.call(photoInput.files, function(f){
      shrink(f).then(function(b){
        pending.push({blob:b, name:'photo.jpg'});
        var img = document.createElement('img'); img.src = URL.createObjectURL(b); preview.appendChild(img);
      });
    });
    photoInput.value = '';
  };

  function send(extra){
    if (busy) return;
    var text = input.value.trim();
    if (!text && pending.length === 0 && !extra) return;
    var fd = new FormData();
    fd.append('text', text);
    pending.forEach(function(p){ fd.append('files', p.blob, p.name); });
    if (extra) fd.append('files', extra.blob, extra.name);
    var shown = { role:'tech', text: extra ? (text || '🎤 Voice note') : text, photos: pending.map(function(p){ return URL.createObjectURL(p.blob); }) };
    add(shown);
    input.value = ''; pending = []; preview.innerHTML = '';
    busy = true; sendBtn.disabled = true; typing(true);
    fetch('/app/chat/send', { method:'POST', body: fd }).then(function(r){
      if (!r.ok) throw new Error('send failed');
      return r.json();
    }).then(function(data){
      typing(false);
      // Replace the optimistic bubble with what the server saved.
      thread.removeChild(thread.querySelectorAll('.msg.tech')[thread.querySelectorAll('.msg.tech').length-1]);
      data.messages.forEach(add);
    }).catch(function(){
      typing(false);
      add({role:'bot', text:'That didn\\'t send. Check your signal and try again.'});
    }).finally(function(){ busy = false; sendBtn.disabled = false; });
  }

  form.onsubmit = function(e){ e.preventDefault(); send(); };
  input.addEventListener('keydown', function(e){ if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 700) { e.preventDefault(); send(); } });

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
.msg{max-width:85%;padding:10px 12px;border-radius:16px;line-height:1.35;word-wrap:break-word}
.msg.tech{align-self:flex-end;background:#123b5c;color:#fff;border-bottom-right-radius:4px}
.msg.bot{align-self:flex-start;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.08);border-bottom-left-radius:4px}
.msg.status{align-self:center;background:#e7f3ec;color:#11633a;font-size:14px;text-align:center;max-width:95%}
.msg img{max-width:180px;max-height:180px;border-radius:10px;display:block;margin-bottom:6px}
.msg .button{margin-top:6px}
#composer{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #e3e6ea;padding:8px 8px calc(8px + env(safe-area-inset-bottom))}
#composer .inner{max-width:640px;margin:0 auto}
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
          <a class="button big" href="/app/chat">+ Request a part</a>
          <h3>${active.length ? "Active" : ""}</h3>
          ${active.map(requestCard)}
          ${older.length ? html`<h3>Earlier</h3>${older.map(requestCard)}` : ""}
          ${rows.length === 0 ? html`<p class="muted">No requests yet. Tap "Request a part" and tell the bot what you need.</p>` : ""}`,
        { person, area: "tech", narrow: true },
      ),
    );
  });

  app.get("/app/chat", (c) => {
    const person = c.get("person");
    const conversation = currentConversation(db, person);
    const messages = conversation ? chatMessages(db, conversation.id) : [];
    const lastId = messages.at(-1)?.id ?? 0;
    const finished = conversation?.status === "submitted";
    return c.html(
      page(
        "Request a part",
        html`<div id="thread" data-last="${lastId}">
            <div class="msg bot">${GREETING}</div>
            ${messages.map((m) => {
              const j = messageJson(m);
              return html`<div class="msg ${m.role}">
                ${j.photos.map((u) => html`<a href="${u}"><img src="${u}" alt="photo" /></a>`)}
                ${m.text ? html`<div>${raw(escapeWithBreaks(m.text))}</div>` : ""}
                ${m.request_id ? html`<a class="button small" href="/app/requests/${m.request_id}">Open request #${requestCode(m.request_id)}</a>` : ""}
              </div>`;
            })}
          </div>
          <div id="composer">
            <div class="inner">
              ${finished
                ? html`<form method="post" action="/app/chat/reset" style="margin-bottom:6px"><button class="light small">Start a new request</button></form>`
                : messages.length
                  ? html`<form method="post" action="/app/chat/reset" style="margin-bottom:6px"><button class="light small">Start over</button></form>`
                  : ""}
              <div id="preview"></div>
              <form id="chat-form" class="row">
                <label class="iconbtn" title="Add photo">📷<input id="chat-photo" type="file" accept="image/*" multiple hidden /></label>
                ${transcriptionEnabled() || deps.transcribeFn ? html`<button type="button" id="mic" class="iconbtn light" title="Voice note">🎤</button>` : ""}
                <textarea id="chat-text" placeholder="Job, unit and part…" rows="1"></textarea>
                <button id="send" class="iconbtn">Send</button>
              </form>
            </div>
          </div>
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
    const result = await sendChatMessage(deps, person, { text, media });
    return c.json({ messages: result.messages.map(messageJson), requestId: result.requestId ?? null });
  });

  app.get("/app/chat/messages", (c) => {
    const person = c.get("person");
    const conversation = currentConversation(db, person);
    const after = Number(c.req.query("after") ?? 0) || 0;
    const messages = conversation ? chatMessages(db, conversation.id, after) : [];
    return c.json({ messages: messages.map(messageJson) });
  });

  app.post("/app/chat/reset", (c) => {
    resetChat(db, c.get("person"));
    return c.redirect("/app/chat");
  });

  app.get("/app/requests/:id{[0-9]+}", (c) => {
    const person = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req || (req.tech_id !== person.id && !person.is_admin)) return c.text("Not found", 404);
    const tech = getPerson(db, req.tech_id);
    const decidedBy = req.decided_by ? getPerson(db, req.decided_by) : undefined;
    return c.html(
      page(
        `Request #${requestCode(req.id)}`,
        html`<div id="notify-box" style="display:none"></div>
          ${timelineBlock(req, tech, decidedBy, activeApprovers(db))}
          ${optionsBlock(req)}
          ${warrantyBlock(req)}
          ${partBlock(req, mediaUrl)}
          ${req.status === "pending" && req.tech_id === person.id
            ? html`<form method="post" action="/app/requests/${req.id}/cancel" onsubmit="return confirm('Cancel request #${requestCode(req.id)}?')">
                <button class="light">Cancel this request</button>
              </form>`
            : ""}
          ${req.status === "pending"
            ? html`<script>
                setInterval(function () {
                  if (document.hidden) return;
                  fetch("/app/requests/${req.id}/status.json")
                    .then(function (r) { return r.json(); })
                    .then(function (d) { if (d.status !== "pending") location.reload(); });
                }, 15000);
              </script>`
            : ""}`,
        { person, area: "tech", narrow: true },
      ),
    );
  });

  app.get("/app/requests/:id{[0-9]+}/status.json", (c) => {
    const person = c.get("person");
    const req = getRequest(db, Number(c.req.param("id")));
    if (!req || (req.tech_id !== person.id && !person.is_admin)) return c.json({ error: "not found" }, 404);
    return c.json({ status: req.status, decided_at: req.decided_at });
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
