// Driving mode: follows the phone's GPS, gives turns on screen and aloud, reroutes when off course.
window.Nav = (() => {
  const P = window.Planner, $ = id => document.getElementById(id), H = 3600;
  let x = null, voice = true, lock = null; // x: everything about the current drive

  const ARROWS = {
    straight: 'M24 42V8M12 20 24 8l12 12', left: 'M34 42V22H10M20 12 10 22l10 10', right: 'M14 42V22h24M28 12l10 10-10 10',
    uturn: 'M34 42V20a10 10 0 0 0-20 0v16M6 28l8 8 8-8', arrive: 'M24 44S10 29 10 19a14 14 0 0 1 28 0c0 10-14 25-14 25zM24 14v10'
  };
  function arrow(m) {
    const k = !m ? 'straight' : m.type === 'arrive' ? 'arrive' : m.dir === 'uturn' ? 'uturn' : /left/.test(m.dir) ? 'left' : /right/.test(m.dir) ? 'right' : 'straight';
    $('arrow').innerHTML = `<path d="${ARROWS[k]}" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  function far(km, aloud) {
    if (x.us()) {
      const mi = km * .621371;
      if (mi < .19) { const f = Math.max(50, Math.round(km * 3280.84 / 50) * 50); return f + (aloud ? ' feet' : ' ft'); }
      const n = mi < 10 ? Math.round(mi * 10) / 10 : Math.round(mi);
      return n + (aloud ? n === 1 ? ' mile' : ' miles' : ' mi');
    }
    if (km < .95) return Math.max(10, Math.round(km * 100) * 10) + (aloud ? ' meters' : ' m');
    return (km < 10 ? Math.round(km * 10) / 10 : Math.round(km)) + (aloud ? ' kilometers' : ' km');
  }
  const long = s => { const m = Math.round(s / 60), h = Math.floor(m / 60); return (h ? h + ' h ' : '') + m % 60 + ' min'; };
  function speak(t) {
    if (!voice || !window.speechSynthesis) return;
    if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel(); // Safari can drop speech that follows a needless cancel
    const u = new SpeechSynthesisUtterance(t.replace(/\bI (\d)/g, 'Interstate $1')); u.lang = 'en-US';
    speechSynthesis.speak(u);
  }
  async function awake() { try { if (x && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch {} }
  document.addEventListener('visibilitychange', awake);
  const text = (big, msg, next = '') => { $('turnDist').textContent = big; $('turnText').textContent = msg; $('turnNext').textContent = next; };

  function start(ctx) {
    if (x) return;
    x = { ...ctx, left: [...ctx.targets], halts: [...(ctx.halts || [])], layer: L.layerGroup().addTo(ctx.map), follow: true, zoom: 16, off: 0, last: 0, said: {} };
    $('dash').classList.remove('full'); $('navMore').setAttribute('aria-expanded', false);
    document.body.classList.add('driving'); $('nav').hidden = false; $('recenter').hidden = true;
    $('ahead').innerHTML = $('halt').innerHTML = ''; $('eta').textContent = $('left').textContent = '–'; $('etaTo').textContent = $('leftTime').textContent = '';
    $('navZoom').textContent = 'See farther';
    x.planLayers.remove(); x.map.closePopup(); x.map.invalidateSize(); Radar.stopLoop();
    arrow(null); text('', 'Finding your location…');
    speak('Starting directions'); // speaking on the tap is what lets phones play later prompts
    awake();
    x.map.on('dragstart', unfollow); x.map.on('zoomstart', zoomStart); x.map.on('zoomend', zoomEnd);
    // Zoom around the car while driving, and let the wheel work.
    x.was = { touchZoom: x.map.options.touchZoom, doubleClickZoom: x.map.options.doubleClickZoom, scrollWheelZoom: x.map.options.scrollWheelZoom };
    Object.assign(x.map.options, { touchZoom: 'center', doubleClickZoom: 'center', scrollWheelZoom: 'center' }); x.map.scrollWheelZoom.enable();
    if (!navigator.geolocation) return text('', 'This browser can’t share your location.');
    x.watch = navigator.geolocation.watchPosition(onFix, e => {
      if (!x) return;
      if (e.code === 1) text('', 'Location is turned off for this site.', 'Allow it in your browser settings, then start again.');
      else if (!x.fix) text('', 'Still looking for a GPS signal…');
      else if (Date.now() - x.fixAt > 30000) $('turnNext').textContent = 'GPS signal lost';
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  }
  function end() {
    if (!x) return;
    navigator.geolocation?.clearWatch(x.watch); clearTimeout(x.retry);
    window.speechSynthesis?.cancel(); lock?.release?.().catch(() => {}); lock = null;
    x.map.off('dragstart', unfollow); x.map.off('zoomstart', zoomStart); x.map.off('zoomend', zoomEnd); Object.assign(x.map.options, x.was); x.map.scrollWheelZoom.disable(); x.layer.remove(); x.planLayers.addTo(x.map);
    const m = x.map, pl = x.planLayers; x = null;
    document.body.classList.remove('driving'); $('nav').hidden = true; m.invalidateSize();
    const b = L.latLngBounds([]); pl.eachLayer(l => l.getBounds && b.extend(l.getBounds())); if (b.isValid()) m.fitBounds(b, { padding: [30, 30] });
  }
  // Whatever zoom the person picks is kept as the car moves.
  const zoomUi = () => { $('navZoom').textContent = x.zoom > 11 ? 'See farther' : 'Close up'; };
  function zoomStart() { x.zooming = true; }
  function zoomEnd() { x.zooming = false; if (x.fix) { x.zoom = x.map.getZoom(); zoomUi(); } }
  function unfollow() { x.follow = false; $('recenter').hidden = false; }

  async function reroute(again) {
    if (x.busy || Date.now() - x.last < 15000) return;
    // Don't get sent back to a steering point we've just missed, for example at a closed road.
    if (again && x.legEnds) x.left = x.left.filter(p => !p.shape || x.legEnds[x.legs.indexOf(p)] - x.pos > 30);
    const me = x, f = x.fix; x.busy = true; x.last = Date.now();
    if (again) { speak('Rerouting'); text('', 'Rerouting…'); }
    else {
      text('', 'Finding the route…');
      // Starting partway along: skip stops already behind us.
      const m = P.match(x.tripRoute, f.lat, f.lon);
      if (m.off < 2) x.halts = x.halts.filter(s => s.t > m.t);
      if (m.off < 2) x.left = x.left.filter((p, i, a) => i === a.length - 1 || p.t > m.t);
    }
    try {
      const j = await x.getJSON(x.OSRM + [{ lat: f.lat, lon: f.lon }, ...x.left].map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') + '?overview=full&geometries=geojson&annotations=duration,distance&steps=true', 'route');
      if (x !== me) return;
      const r = j.routes[0];
      x.route = P.buildRoute(r); x.legs = [...x.left]; x.turns = P.maneuvers(r, i => x.legs[i].shape); x.said = {}; x.off = 0; x.hint = null; x.series = null; x.pos = 0;
      let sum = 0; x.legEnds = r.legs.map(l => sum += l.distance / 1000); x.wxAt = 0;
      x.layer.clearLayers(); x.me = null;
      const line = x.route.c.map(c => [c[1], c[0]]);
      L.polyline(line, { color: '#fff', weight: 12 }).addTo(x.layer); L.polyline(line, { color: '#0069c2', weight: 7 }).addTo(x.layer);
      const e = x.left[x.left.length - 1];
      L.marker([e.lat, e.lon], { icon: L.divIcon({ className: 'pin end', html: '★', iconSize: [30, 30] }) }).addTo(x.layer);
      // Gas and meal stops are signposts, not waypoints: the right station may not be in the town centre.
      for (const s of x.halts) {
        const m = P.match(x.route, s.lat, s.lon); s.km = m.off < 8 ? m.km : null; s.rt = m.t;
        if (s.km != null) L.marker([s.lat, s.lon], { icon: L.divIcon({ className: 'pin halt', html: s.gas ? 'Gas' : 'Eat', iconSize: [38, 24] }) }).addTo(x.layer);
      }
      x.busy = false; x.fresh = true; update();
    } catch (e) {
      if (x !== me) return;
      x.busy = false; text('', e.message, 'Trying again shortly.');
      x.retry = setTimeout(() => { if (x === me) reroute(again); }, 16000);
    }
  }

  function onFix(g) {
    if (!x || x.done) return;
    const c = g.coords; x.fixAt = Date.now();
    x.fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy || 20, head: c.speed > 1.5 && c.heading != null && !isNaN(c.heading) ? c.heading : null };
    if (!x.route) return reroute(false);
    update();
  }

  function update() {
    const f = x.fix, m = P.match(x.route, f.lat, f.lon, x.hint), on = m.off < Math.max(.08, Math.min(.3, f.acc * 1.5 / 1000));
    drawMe(f.head ?? m.bearing);
    if (!on) { if (++x.off >= 4) return reroute(true); }
    else { x.off = 0; x.hint = m.i; x.pos = m.km; x.fresh = false; }
    // A new route is shown at once, even if the car moved on while it was loading.
    if (x.busy || (!on && !x.fresh)) return;
    const total = x.route.total - m.t, endKm = x.route.dist - m.km, i = x.turns.findIndex(t => t.km > m.km + .015), t = x.turns[i];
    // Drop stops once passed, so a reroute doesn't send us back to them.
    x.left = x.legs.filter((p, k) => k === x.legs.length - 1 || x.legEnds[k] > m.km + .05);
    if (endKm < .06) {
      x.done = true; navigator.geolocation.clearWatch(x.watch);
      arrow({ type: 'arrive' }); text('', 'You’ve arrived', x.left[x.left.length - 1].name); speak('You have arrived');
      $('left').textContent = far(0); $('leftTime').textContent = ''; return;
    }
    const d = t.km - m.km, n = x.turns[i + 1];
    arrow(t); text(far(d), t.text, n && n.km - t.km < .5 ? 'Then ' + n.text[0].toLowerCase() + n.text.slice(1) : '');
    // Speak each turn about a mile out, a quarter mile out, and at the turn.
    const stage = d < .1 ? 3 : d < .45 ? 2 : d < 1.7 ? 1 : 0, was = x.said[i];
    if (was == null || stage > was) {
      x.said[i] = stage;
      if (stage === 3) speak(t.text);
      else if (stage) speak(`In ${far(d, true)}, ${t.text[0].toLowerCase() + t.text.slice(1)}`);
      else speak(`Continue for ${far(d, true)}`);
    }
    $('eta').textContent = x.clock(Date.now() / 1000 + total, x.tz); $('etaTo').textContent = 'Arrive ' + x.left[x.left.length - 1].name;
    $('left').textContent = far(endKm); $('leftTime').textContent = long(total);
    halt(m); weather(m);
  }

  // The next gas or meal stop, with a spoken heads-up about ten miles before it.
  function halt(m) {
    x.halts = x.halts.filter(s => s.km == null || (s.km > m.km - .8 && P.km(s.lat, s.lon, x.fix.lat, x.fix.lon) > .8));
    const s = x.halts.filter(s => s.km != null).sort((a, b) => a.km - b.km)[0];
    if (!s) { $('halt').innerHTML = ''; x.haltFor = null; return; }
    if (x.haltFor !== s) { x.haltFor = s; $('halt').innerHTML = `<p><b>${x.esc(s.title)}</b><span></span></p><div>${s.links}</div>`; } // keep the links still, so a tap always lands
    const d = Math.max(0, s.km - m.km);
    $('halt').classList.toggle('near', d < 32); // the folded panel shows a stop only in the last 20 miles
    $('halt').querySelector('span').textContent = `In ${far(d)}, about ${x.clock(Date.now() / 1000 + Math.max(0, s.rt - m.t), s.tz)}`;
    if (!s.told && d < 16.5 && d > 1 && !(window.speechSynthesis && speechSynthesis.speaking)) { s.told = true; speak(`${s.aloud} in ${far(d, true)}${s.town ? ', at ' + s.town : ''}`); }
  }


  async function weather(m) {
    if (Date.now() - x.wxAt > 18e5) { // refresh the forecast every half hour
      const me = x, route = x.route; x.wxAt = Date.now();
      try { const s = await x.forecast(route, 14); if (x !== me || x.route !== route) return; x.series = s; }
      catch { if (x === me) x.wxAt = Date.now() - 15e5; } // try again in five minutes
      if (x !== me) return;
    }
    if (!x.series) return;
    const now = Date.now() / 1000, left = x.route.total - m.t, at = left < 1.5 * H ? [0, left] : left < 2.5 * H ? [0, H, left] : [0, H, 2 * H];
    $('ahead').innerHTML = at.map((s, k) => {
      const w = P.weatherAt(x.series, m.t + s, now + s), h = P.hazard(w);
      return w ? `<div class="${h.level > 1 ? 'bad' : ''}">${x.icon(w)}<b>${x.deg(w.temp)}</b><small>${!s ? 'Now' : s === left ? 'On arrival' : 'In ' + k + ' h'}: ${x.esc((h.label || x.CODES[w.code] || 'Mixed').toLowerCase())}</small></div>` : '';
    }).join('');
  }

  function drawMe(deg) {
    const f = x.fix, ll = [f.lat, f.lon];
    const html = `<svg viewBox="0 0 44 44" style="transform:rotate(${Math.round(deg)}deg)"><circle cx="22" cy="22" r="20" fill="#fff"/><path d="M22 6 34 34 22 28 10 34z" fill="#c8202f"/></svg>`;
    if (!x.me) x.me = L.marker(ll, { zIndexOffset: 1000, icon: L.divIcon({ className: 'me', html, iconSize: [44, 44] }) }).addTo(x.layer);
    else { x.me.setLatLng(ll); const s = x.me.getElement()?.querySelector('svg'); if (s) s.style.transform = `rotate(${Math.round(deg)}deg)`; }
    if (x.follow && !x.zooming) x.map.setView(ll, x.zoom, { animate: false });
  }

  // Keep map controls clear of the panels, whatever height they grow to.
  const fit = new ResizeObserver(() => { for (const i of ['turn', 'dash']) document.body.style.setProperty('--' + i, $(i).offsetHeight + 'px'); });
  fit.observe($('turn')); fit.observe($('dash'));
  $('navEnd').onclick = end;
  $('navVoice').onclick = e => { voice = !voice; e.target.textContent = voice ? 'Voice on' : 'Voice off'; e.target.setAttribute('aria-pressed', voice); if (!voice) window.speechSynthesis?.cancel(); };
  $('recenter').onclick = () => { x.follow = true; $('recenter').hidden = true; if (x.fix) x.map.setView([x.fix.lat, x.fix.lon], x.zoom); };
  $('navZoom').onclick = () => { x.follow = true; $('recenter').hidden = true; x.zoom = x.zoom > 11 ? 8 : 16; if (x.fix) x.map.setView([x.fix.lat, x.fix.lon], x.zoom); zoomUi(); };
  $('navMore').onclick = () => $('navMore').setAttribute('aria-expanded', $('dash').classList.toggle('full'));
  return { start, end, unlock: () => speak('Planning your drive') };
})();
