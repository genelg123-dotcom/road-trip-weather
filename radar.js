// Live US rain and snow radar (NEXRAD mosaic) with a loop of the last 50 minutes.
window.Radar = (() => {
  const AGES = [50, 40, 30, 20, 10, 0], KEY = 'road-weather-radar';
  let map, on = true, frames = {}, timer = null, shown = 0, ui;
  try { on = localStorage.getItem(KEY) !== 'off'; } catch {}
  const url = age => 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913' + (age ? `-m${String(age).padStart(2, '0')}m` : '') + '/{z}/{x}/{y}.png?t=' + Math.floor(Date.now() / 3e5);
  function layer(age) {
    if (!frames[age]) frames[age] = L.tileLayer(url(age), { opacity: 0, maxNativeZoom: 8, maxZoom: 18, zIndex: 5, attribution: 'Radar: <a href="https://mesonet.agron.iastate.edu/">IEM</a>' }).addTo(map);
    return frames[age];
  }
  function show(age) {
    shown = age; layer(age);
    for (const a in frames) frames[a].setOpacity(+a === age ? 0.6 : 0);
    ui.when.textContent = age ? age + ' min ago' : 'Now';
  }
  function clear() { for (const a in frames) frames[a].remove(); frames = {}; }
  function stop() { clearInterval(timer); timer = null; ui.play.textContent = 'Play'; ui.play.setAttribute('aria-label', 'Play radar loop'); }
  function draw() {
    ui.toggle.setAttribute('aria-pressed', on); ui.toggle.textContent = on ? 'Radar on' : 'Radar off';
    ui.play.hidden = ui.when.hidden = ui.key.hidden = !on;
    if (on) show(0); else { stop(); clear(); }
  }
  function add(m) {
    map = m;
    const c = L.control({ position: 'topright' });
    c.onAdd = () => {
      const d = L.DomUtil.create('div', 'radar');
      d.innerHTML = '<button type="button" class="open" aria-expanded="false">Radar</button><button type="button"></button><button type="button">Play</button><span></span><div class="key">Light<i></i>Heavy</div>';
      const [open, toggle, play] = d.querySelectorAll('button');
      // Folded down to one small button so it doesn't cover the map.
      open.onclick = () => open.setAttribute('aria-expanded', d.classList.toggle('full'));
      ui = { toggle, play, when: d.querySelector('span'), key: d.querySelector('.key') };
      L.DomEvent.disableClickPropagation(d);
      toggle.onclick = () => { on = !on; try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch {} draw(); };
      play.onclick = () => {
        if (timer) { stop(); show(0); return; }
        AGES.forEach(layer); play.textContent = 'Stop'; let i = 0, hold = 0;
        show(AGES[0]);
        timer = setInterval(() => { if (AGES[i] === 0 && hold++ < 2) return; hold = 0; i = (i + 1) % AGES.length; show(AGES[i]); }, 600);
      };
      return d;
    };
    c.addTo(map); draw();
    // New images arrive every five minutes; swap once the new ones have loaded to avoid a flash.
    setInterval(() => {
      if (!on || timer || document.hidden) return;
      const old = frames; frames = {}; show(0);
      const done = () => { for (const a in old) old[a].remove(); };
      frames[0].once('load', done); setTimeout(done, 15000);
    }, 3e5);
  }
  return { add, stopLoop: () => { if (timer) { stop(); show(0); } } };
})();
