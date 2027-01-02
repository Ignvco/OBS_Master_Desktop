// Serialized into the sandboxed renderer. No Node access or calls to App services.
module.exports = async function exerciseEpisodes() {
  const raw = window.fetch.bind(window);
  const actions = [];
  const writes = [];
  const gestures = [];
  const state = '/api/station/state';
  const library = '/api/station/library';
  const json = async (url, init) => {
    const response = await raw(url, { cache: 'no-store', signal: AbortSignal.timeout(6000), ...init });
    if (!response.ok) throw new Error(url + ' HTTP ' + response.status);
    return response.json();
  };
  const snapshot = async () => {
    const s = await json(state);
    return { revision: s.revision, episode: s.state.episode, library: (await json(library)).library };
  };
  const io = async () => (await json('/__om16a3_io_snapshot__')).diskIo;
  const canonical = v => JSON.stringify(v, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
  const same = (a, b) => canonical(a) === canonical(b);
  const entries = s => s.library.episodes;
  const find = (s, id) => entries(s).find(e => e.id === id);
  const backups = () => JSON.parse(localStorage.getItem('stdq_obs_master_backups_v3') || '[]').length;
  const all = selector => Array.from(document.querySelectorAll(selector)).filter(e => e.getClientRects().length);
  const button = label => all('button').find(b => b.textContent.trim().startsWith(label) || b.getAttribute('aria-label') === label);
  const row = title => all('.lib-episodes button[aria-pressed]').find(b =>
    Array.from(b.querySelectorAll('div')).some(d => d.textContent.trim() === title));
  const active = title => row(title)?.textContent.includes('ACTIVO');
  const field = name => all('label').find(l => l.textContent.trim().startsWith(name))?.querySelector('input');
  const title = () => field('Título')?.value;
  const alert = () => document.querySelector('.lib-episodes [role=alert]');
  const retry = () => Array.from(alert()?.querySelectorAll('button') || []).find(b => b.textContent.trim() === 'Reintentar');
  const click = el => {
    if (!el || el.disabled || !el.getClientRects().length) throw new Error('Missing/disabled control ' + el?.textContent);
    el.scrollIntoView({ block: 'center' });
    el.click();
  };
  const input = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const until = async (test, name) => {
    const end = performance.now() + 6500;
    while (!test()) {
      if (performance.now() > end) throw new Error('Timeout ' + name);
      await new Promise(resolve => setTimeout(resolve, 12));
    }
  };
  const select = async ep => {
    await until(() => row(ep.title), 'row ' + ep.title);
    click(row(ep.title));
    await until(() => title() === ep.title && !button('Activar episodio')?.disabled, 'selected ' + ep.title);
  };
  let hold;
  let step = 'boot';
  window.fetch = async (url, init) => {
    const route = new URL(url.url || url, location.href).pathname;
    const method = init?.method || url.method || 'GET';
    if (method === 'GET' || ![state, library].includes(route)) return raw(url, init);
    const body = JSON.parse(init.body);
    const rec = { route, method, activate: body.activateEpisodeId, target: body.episode?.id };
    const clicked = gestures[writes.length];
    writes.push(rec);
    if (hold) await hold;
    const res = await raw(url, init);
    const data = await res.clone().json();
    Object.assign(rec, { ackMs: performance.now() - clicked, status: res.status, revision: data.revision, saved: data.episode?.id,
      synced: data.librarySynced, code: data.code, responseEpisode: data.episode, responseLibrary: data.library });
    return res;
  };
  // A measurement includes the acknowledgement and React's observable result.
  // Diagnostic GETs and setup (upload, concurrent deletion, fault arming) bypass the tap.
  async function measure(name, act, rendered, count = 1) {
    step = name;
    const before = await snapshot();
    const start = await io();
    const mark = writes.length;
    const copies = backups();
    const t0 = performance.now();
    if (count === 1) gestures.push(t0);
    await act();
    await until(() => writes.length >= mark + count && writes.slice(mark).every(w => w.status) && rendered(), name);
    const ms = performance.now() - t0;
    const after = await snapshot();
    const end = await io();
    const delta = file => (end.byTargetBasename[file]?.renames || 0) - (start.byTargetBasename[file]?.renames || 0);
    const batch = writes.slice(mark);
    const last = batch.at(-1);
    actions.push({ name, ms, before: before.revision, after: after.revision, active: after.episode.id,
      backups: backups() - copies, requests: batch.map(({responseEpisode, responseLibrary, ...w}) => w),
      responseMatches: same(last.responseLibrary, after.library) &&
        (last.route === library || same(last.responseEpisode, after.episode)),
      station: delta('station.json'), catalog: delta('library.json'), journal: delta('.episode-sync-journal.json'),
      fsync: end.totalFsyncCalls - start.totalFsyncCalls, instrumented: start.instrumented && end.instrumented });
    return after;
  }
  const activate = async (name, ep) => {
    await select(ep);
    return measure(name, () => click(button('Activar episodio')), () => active(ep.title));
  };
  const armFault = () => json('/__om16a3_fault__', { method: 'POST', body: JSON.stringify({
    active: true, route: state, method: 'PATCH', count: 1, status: 503,
  }) });
  const checks = {};
  try {
    const initial = await snapshot();
    const original = initial.episode;
    const asset = initial.library.assets[0].id;
    await until(() => active(original.title), 'initial');
    const name = 'OM16B4 nuevo';
    input(document.querySelector('[aria-label="Título del nuevo episodio"]'), name);
    await until(() => !button('Crear y activar')?.disabled, 'create enabled');
    const created = await measure('create', () => click(button('Crear y activar')), () => active(name) && title() === name);
    const b = created.episode;
    const unique = (prev, next) => !find(prev, next.episode.id) && entries(next).length === entries(prev).length + 1
      && entries(prev).every(e => same(e, find(next, e.id))) && same(next.episode, find(next, next.episode.id));
    const newBlocks = (prev, next) => new Set(next.rundown.map(block => block.id)).size === 8 &&
      next.rundown.every(block => block.id && !prev.rundown.some(old => old.id === block.id));
    checks.create = unique(initial, created) && b.title === name && b.description === '' && b.subtitle === ''
      && ['tags','phrases','questions','quotes','scriptures','tickerNews','assetIds'].every(key => same(b[key], []))
      && b.number === original.number + 1 && same(b.hosts, original.hosts) && newBlocks(original, b);
    const duplicated = await measure('duplicate', () => click(button('Duplicar episodio')),
      () => active(name + ' — copia') && title() === name + ' — copia');
    let a = duplicated.episode;
    const blocks = ep => ep.rundown.map(({id, ...block}) => block);
    checks.duplicate = unique(created, duplicated) && same(blocks(a), blocks(b)) && same(blocks(b), blocks(original))
      && newBlocks(b, a) && a.number === b.number + 1
      && same({ ...b, id: a.id, title: a.title, number: a.number, rundown: a.rundown, date: a.date }, a);
    click(button('Recursos'));
    await until(() => button('Vincular al episodio'), 'assets');
    const link = await measure('link', () => click(button('Vincular al episodio')), () => button('Desvincular del episodio'));
    const unlink = await measure('unlink', () => click(button('Desvincular del episodio')), () => button('Vincular al episodio'));
    checks.link = same(link.episode, { ...a, assetIds: [asset] }) && same(find(link, a.id), link.episode)
      && same(unlink.episode, a) && same(find(unlink, a.id), a);
    click(button('Episodios'));
    await select(b);
    input(field('Etiquetas'), 'OM16B4');
    const edit = await measure('edit', () => click(button('Guardar cambios')), () => !button('Guardar cambios').disabled);
    const edited = { ...b, tags: ['OM16B4'] };
    checks.edit = same(edit.episode, a) && same(find(edit, b.id), edited) && same(find(edit, a.id), a)
      && same(find(edit, original.id), original) && active(a.title);
    await armFault();
    const failed = await measure('fail', () => click(button('Activar episodio')), () => retry());
    const untouched = same(failed, edit) && active(a.title) && title() === b.title;
    const retried = await measure('retry', () => click(retry()), () => !alert() && !button('Guardar cambios').disabled);
    checks.retry = untouched && active(b.title) && same(retried.episode, edited) && same(find(retried, a.id), a);
    if (retried.episode.id === b.id) await activate('return', a);

    const rows = () => all('.om06b-row');
    const expand = async target => {
      const block = rows().find(r => r.querySelector('strong').textContent === target.title);
      click(block.querySelector('[aria-expanded]'));
      await until(() => block.querySelector('[aria-label="Subir bloque"]'), 'expand');
      return () => block.querySelector('[aria-label="Subir bloque"]');
    };
    // Independent oracle for the eight synthetic five-minute slots. Move one identity
    // five places up. Notes and all other fields follow the block, not the slot.
    const move = (ep, id) => {
      const next = structuredClone(ep);
      const index = next.rundown.findIndex(b => b.id === id);
      const [block] = next.rundown.splice(index, 1);
      next.rundown.splice(index - 1, 0, block);
      next.rundown.forEach((item, i) => {
        item.order = i + 1;
        item.timePlanned = '21:' + String(i * 5).padStart(2, '0') + ':00';
      });
      return next;
    };
    const prepare = async () => {
      click(button('Preparación'));
      await until(() => rows().length === 8, 'preparation');
    };
    const openLibrary = async () => {
      click(button('Biblioteca'));
      await until(() => active(a.title), 'active A');
    };
    const exact = (s, ep) => same(s.episode, ep) && same(find(s, ep.id), ep);
    await prepare();
    let target = a.rundown.at(-1);
    const up = await expand(target);
    checks.order = true;
    for (let i = 1; i <= 5; i++) {
      a = move(a, target.id);
      const s = await measure('up' + i, () => click(up()), () =>
        rows()[7-i].querySelector('strong').textContent === target.title);
      checks.order &&= exact(s, a);
    }
    await openLibrary();
    const toB = await activate('activateB', edited);
    const toA = await activate('activateA', a);
    checks.order &&= exact(toB, edited) && same(find(toB, a.id), a) && exact(toA, a);

    await prepare();
    target = a.rundown.at(-1);
    const slowUp = await expand(target);
    const requested = [];
    const slow = await measure('slow', async () => {
      let release;
      hold = new Promise(resolve => { release = resolve; });
      const mark = writes.length;
      try {
        for (let i = 0; i < 5; i++) {
          gestures.push(performance.now());
          click(slowUp());
          a = move(a, target.id);
          requested.push(a.rundown.map(block => block.id));
          if (i === 0) await until(() => writes.length > mark, 'pending PATCH');
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        await openLibrary();
        await select(edited);
        gestures.push(performance.now());
        click(button('Activar episodio'));
      } finally {
        hold = null;
        release();
      }
    }, () => active(b.title) || alert(), 6);
    const confirmed = writes.slice(-6, -1).map(w => w.responseEpisode?.rundown.map(block => block.id));
    checks.slow = exact(slow, edited) && same(find(slow, a.id), a) && same(requested, confirmed);
    if (active(b.title)) {
      const back = await activate('slowReturn', a);
      checks.slow &&= exact(back, a);
    } else checks.slow = false;

    await select(original);
    await armFault();
    const failDelete = await measure('failDelete', () => click(button('Activar episodio')), () => retry());
    await json(library, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.delete', id: original.id }) });
    const deleted = await measure('deleted', () => click(retry()), () => !retry() && !button('Guardar cambios').disabled);
    checks.deleted = same(deleted.episode, failDelete.episode) && same(find(deleted, b.id), find(failDelete, b.id))
      && entries(deleted).length === 2 && same(find(deleted, a.id), deleted.episode)
      && !find(deleted, original.id) && !retry() && alert()?.textContent.includes('ya no existe');
    return { actions, checks, requested, confirmed, deletedId: original.id, final: await snapshot() };
  } catch (e) {
    return { error: step + ' ' + e.message + ' ' + e.stack + ' ' + JSON.stringify(writes.map(w => [w.method,w.status,w.code])) };
  } finally {
    window.fetch = raw;
  }
};
