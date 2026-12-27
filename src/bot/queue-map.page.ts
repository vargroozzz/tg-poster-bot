// The widget's page. Telegram caps it at 32768 bytes, and 4096 after zlib -9; a sent map keeps the page it was sent with.
// State (chatData) and answers are a QueueMapView (core/queue/queue-map.ts), with msg and bad after a tap, or { error }.
// Requests are "map:day:<channel>:<yyyymmdd>" and "map:open:<channel>:<minute>:<tag>".
// Telegram allows a widget one background request per 5 s and one at a time; REFRESH_MS is ours.
// The bubble is at most 600 px high: a 25-hour day of 15-minute slots has to fit.
export const REFRESH_MS = 15_000;
export const RETRY_MS = 5000;

export const QUEUE_MAP_HTML = `<style>
.nav{display:flex;gap:6px;margin-bottom:6px;align-items:center}
.nav button{width:44px;height:36px;padding:0}
.nav b{flex:1;text-align:center;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#grid{display:grid;gap:3px;grid-template-columns:repeat(6,minmax(0,1fr))}
#grid.q{grid-template-columns:repeat(8,minmax(0,1fr))}
#grid.old{opacity:.4}
#grid div{box-sizing:border-box;height:40px;border-radius:6px;border:1px solid transparent;font-size:12px;line-height:1.15;display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--tg-theme-hint-color)}
#grid.q div{height:32px;font-size:11px}
#grid .free{background:var(--tg-theme-secondary-bg-color);color:var(--tg-theme-text-color)}
#grid .sleep{border:1px dashed var(--tg-theme-hint-color)}
#grid .post{background:var(--tg-theme-button-color);color:var(--tg-theme-button-text-color);font-weight:700}
#grid .ride{border:2px solid var(--tg-theme-button-color);color:var(--tg-theme-text-color);font-weight:700}
#grid span{pointer-events:none;font-size:10px}
#msg{text-align:center;font-size:13px;line-height:18px;min-height:18px;margin-top:4px;color:var(--tg-theme-hint-color)}
#msg.bad{color:var(--tg-theme-destructive-text-color)}
</style>
<div class="nav"><button id="cp">‹</button><b id="ch"></b><button id="cn">›</button></div>
<div class="nav"><button id="dp">‹</button><b id="day"></b><button id="dn">›</button></div>
<div id="grid"></div>
<div id="msg"></div>
<script>
const W = window.TelegramWidget, $ = (id) => document.getElementById(id);
const read = (text) => { try { return JSON.parse(text); } catch { return null; } };
const two = (n) => String(n).padStart(2, '0');
const utc = (d, add) => new Date(Date.UTC(+d.slice(0, 4), d.slice(4, 6) - 1, +d.slice(6) + add));
const move = (d, add) => { const t = utc(d, add); return t.getUTCFullYear() + two(t.getUTCMonth() + 1) + two(t.getUTCDate()); };
const name = (d) => { const t = utc(d, 0); return 'Sun Mon Tue Wed Thu Fri Sat'.split(' ')[t.getUTCDay()] + ' ' + t.getUTCDate() + ' ' + 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[t.getUTCMonth()]; };
let kept = null;
try { kept = read(localStorage.getItem('map')); } catch {}
let view = kept || read(W.chatData), want = { c: view.c, d: view.d };
let busy = false, tapped = '', note = '', bad = false, timer = 0, tags = {};
const settled = () => want.c === view.c && want.d === view.d;

function draw() {
  const v = view, ready = settled(), other = want.c !== v.c;
  $('ch').textContent = other ? '…' : v.t + (v.p === v.c ? '' : ' · ' + v.i);
  $('cp').style.visibility = $('cn').style.visibility = v.p === v.c ? 'hidden' : '';
  $('cp').disabled = $('cn').disabled = other;
  $('day').textContent = name(want.d) + (want.d === v.a ? ' · today' : '');
  $('dp').disabled = want.d <= v.b[0];
  $('dn').disabled = want.d >= v.b[1];
  let html = '', posts = 0, tag = 0;
  tags = {};
  for (let i = 0; i < v.k.length; i++) {
    const k = v.k[i], at = i * v.s, clock = (at + (v.x && at >= v.x[0] ? v.x[1] : 0)) % 1440;
    const ride = k >= 'a' && k <= 'i', count = ride ? k.charCodeAt(0) - 96 : +k || 0;
    if (count) { tags[i] = v.g.slice(tag, tag += 4); posts += count; }
    html += '<div data-i="' + i + '" class="' + (ride ? 'ride' : count ? 'post' : k === '.' ? 'free' : k === 's' ? 'sleep' : '') + '">'
      + (k === '_' ? '' : two(Math.floor(clock / 60)) + ':' + two(clock % 60)) + (ride || count > 1 ? '<span>' + (ride ? '↳' : '') + (count > 1 ? '×' + count : '') + '</span>' : '') + '</div>';
  }
  $('grid').innerHTML = html;
  $('grid').className = (v.s === 15 ? 'q' : '') + (ready ? '' : ' old');
  $('msg').className = bad ? 'bad' : '';
  $('msg').textContent = note || (!ready ? 'Loading…' : tapped ? 'Opening…' : (posts || 'No') + (posts === 1 ? ' post' : ' posts') + ' this day, ' + v.q + ' queued');
}

function send() {
  if (busy) return;
  clearTimeout(timer);
  const { c, d } = want, open = tapped;
  let wait = ${REFRESH_MS};
  busy = true;
  W.request(open || 'map:day:' + c + ':' + d).then(({ result }) => {
    const answer = read(result);
    if (!answer || answer.error) throw { text: answer ? answer.error : 'Bad answer from the bot.' };
    note = answer.msg || ''; bad = !!answer.bad;
    if (tapped === open) tapped = '';
    // Moved on to another day or channel meanwhile: that one is asked for next.
    if (want.c !== c || want.d !== d) return;
    view = answer; want = { c: view.c, d: view.d };
    try { localStorage.setItem('map', JSON.stringify({ ...answer, msg: '' })); } catch {}
  }).catch((e) => {
    wait = ${RETRY_MS};
    // Said by Telegram, not the bot: the same request goes out again in a moment.
    if (e.code === 'RATE_LIMITED') return;
    if (tapped === open) tapped = '';
    bad = true;
    note = (e.text || (e.code === 'TIMEOUT' ? 'No answer from the bot.' : 'Could not reach the bot (' + (e.code || 'error') + ').')) + (open ? ' Tap the post again.' : ' Retrying…');
  }).then(() => {
    busy = false;
    draw();
    if (wait === ${REFRESH_MS} && (tapped || !settled())) send();
    else timer = setTimeout(refresh, wait);
  });
}
// Off screen it stays quiet; "activated" starts it again.
const refresh = () => { if (W.isActive !== false) send(); };
// A tap still waiting to go out belongs to the day being left.
const go = (c, d) => { want = { c, d }; tapped = ''; note = ''; bad = false; W.HapticFeedback.selectionChanged(); draw(); send(); };

$('cp').onclick = () => go(view.p, want.d);
$('cn').onclick = () => go(view.n, want.d);
$('dp').onclick = () => go(want.c, move(want.d, -1));
$('dn').onclick = () => go(want.c, move(want.d, 1));
$('grid').onclick = (event) => {
  const i = event.target.getAttribute('data-i');
  // Waiting out the rate limit, a new tap goes out at once: Telegram limits only requests made without one.
  if (!tags[i] || (busy && tapped) || !settled()) return;
  tapped = 'map:open:' + view.c + ':' + (view.m + i * view.s) + ':' + tags[i];
  note = ''; bad = false;
  W.HapticFeedback.selectionChanged();
  draw();
  send();
};
W.onEvent('activated', send);
draw();
send();
</script>`;
