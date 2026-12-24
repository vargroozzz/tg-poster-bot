// The widget's page. Telegram caps it at 32768 bytes, and 4096 after zlib -9; a sent dial keeps the page it was sent with.
// State (chatData) is a SleepWindow or null; requests are "get", "save:<start>:<end>" and "off", answered { window } or { error }.
// Hours are tapped, not dragged: a vertical drag always scrolls the chat.
export const SLEEP_DIAL_HTML = `<style>
#top,#act{display:flex;gap:8px}
#top button,#act button{flex:1}
#top button{background:var(--tg-theme-secondary-bg-color);color:var(--tg-theme-text-color);border:2px solid transparent}
#top .on{border-color:var(--tg-theme-button-color)}
#dial{max-width:300px;margin:8px auto}
svg{display:block;width:100%}
text{font-size:11px;text-anchor:middle;fill:var(--tg-theme-text-color);pointer-events:none}
#msg{text-align:center;color:var(--tg-theme-hint-color);min-height:1.4em;margin-bottom:8px}
#msg.bad{color:var(--tg-theme-destructive-text-color)}
</style>
<div id="top"><button id="from"></button><button id="to"></button></div>
<div id="dial"></div>
<div id="msg"></div>
<div id="act"><button id="save">Save</button><button id="off">Turn off</button></div>
<script>
const W = window.TelegramWidget, $ = (id) => document.getElementById(id);
const hh = (h) => String(h).padStart(2, '0') + ':00';
const read = () => { try { return JSON.parse(W.chatData); } catch { return null; } };
const at = (h, r) => { const a = h * Math.PI / 12; return (120 + r * Math.sin(a)).toFixed(1) + ' ' + (120 - r * Math.cos(a)).toFixed(1); };
let saved = read(), draft = saved || { startHour: 1, endHour: 9 };
let field = 'startHour', touched = false, busy = '', error = '';

function draw() {
  const s = draft.startHour, e = draft.endHour, valid = e > s, live = saved || touched;
  const color = 'var(--tg-theme-' + (live ? 'button' : 'hint') + '-color)';
  let svg = '<svg viewBox="0 0 240 240"><circle cx="120" cy="120" r="98" fill="none" stroke="var(--tg-theme-secondary-bg-color)" stroke-width="34"/>';
  if (valid) svg += '<path d="M' + at(s, 98) + 'A98 98 0 ' + (e - s > 12 ? 1 : 0) + ' 1 ' + at(e, 98) + '" fill="none" stroke-linecap="round" stroke-width="30" stroke="' + color + '"/>';
  for (let h = 0; h < 24; h++) {
    const [x, y] = at(h, 98).split(' '), end = h === s || h === e;
    if (end) svg += '<circle cx="' + x + '" cy="' + y + '" r="13" fill="var(--tg-theme-bg-color)" stroke-width="2" stroke="' + color + '"/>';
    svg += '<text x="' + x + '" y="' + (+y + 4) + '"' + (end ? ' style="font-weight:700"' : valid && h > s && h < e ? ' style="fill:var(--tg-theme-' + (live ? 'button-text' : 'bg') + '-color)"' : '') + '>' + h + '</text>'
      + '<path data-h="' + h + '" fill="transparent" d="M' + at(h - .5, 70) + 'L' + at(h - .5, 120) + 'L' + at(h + .5, 120) + 'L' + at(h + .5, 70) + 'Z"/>';
  }
  $('dial').innerHTML = svg + '<text x="120" y="118" style="font-size:20px;font-weight:700">' + (live ? valid ? e - s + ' h' : '?' : 'Off')
    + '</text><text x="120" y="138" style="fill:var(--tg-theme-hint-color)">Kyiv time</text></svg>';
  $('from').textContent = 'From ' + hh(s);
  $('to').textContent = 'To ' + hh(e);
  $('from').className = field === 'startHour' ? 'on' : '';
  $('to').className = field === 'endHour' ? 'on' : '';
  $('msg').className = error || !valid ? 'bad' : '';
  $('msg').textContent = busy ? busy === 'get' ? 'Loading…' : 'Saving…' : error || (!valid ? 'The end must be after the start, on the same day'
    : touched ? 'Not saved yet' : saved ? 'New posts skip ' + hh(s) + ' to ' + hh(e) : 'Sleep hours are off');
  $('save').disabled = busy || !valid;
  $('off').disabled = busy;
}

function ask(data) {
  if (busy) return;
  busy = data; error = '';
  W.request(data).then(({ result }) => {
    const answer = JSON.parse(result);
    if (answer.error) { if (data !== 'get') error = answer.error; return; }
    saved = answer.window;
    if (data !== 'get') touched = false;
    if (!touched) draft = saved || draft;
  }).catch((e) => {
    if (data === 'get') return;
    error = e.code === 'TIMEOUT' ? 'No answer from the bot. Send /sleep to check.' : 'Not saved (' + (e.code || 'bad answer') + '). Try again.';
  }).then(() => { busy = ''; draw(); });
  draw();
}

$('from').onclick = () => { field = 'startHour'; draw(); };
$('to').onclick = () => { field = 'endHour'; draw(); };
$('save').onclick = () => ask('save:' + draft.startHour + ':' + draft.endHour);
$('off').onclick = () => ask('off');
$('dial').onclick = (event) => {
  const hour = event.target.getAttribute('data-h');
  if (hour === null || busy && busy !== 'get') return;
  draft = { ...draft, [field]: +hour };
  field = field === 'startHour' ? 'endHour' : 'startHour';
  touched = true; error = '';
  W.HapticFeedback.selectionChanged();
  draw();
};
W.onEvent('chatDataChanged', () => { saved = read(); if (!touched) draft = saved || draft; draw(); });
// The hours may have changed elsewhere since the bot last updated this message.
W.onEvent('activated', () => ask('get'));
ask('get');
</script>`;
