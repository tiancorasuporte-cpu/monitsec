import PhotoSwipe from '/vendor/photoswipe.esm.min.js';

const PAGE_SIZE = 24;
const SEVERITY_LABEL = { critical: 'Crítico', high: 'Alto', medium: 'Médio', low: 'Baixo' };
const STATUS_LABEL = { online: 'Online', offline: 'Offline', auth_error: 'Erro de login', unknown: 'Verificando…' };

const state = { categories: {}, offset: 0, total: 0, deviceId: null, devices: [], role: '', tenantId: null, tenantName: '', tenants: [], users: [] };
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR') : '-');
const icon = (name) => `<i data-lucide="${name}"></i>`;
function paintIcons() {
  window.lucide?.createIcons({ icons: window.lucide.icons });
}
function setLive(on, text) {
  const live = $('#live');
  live.className = `live ${on ? 'on' : 'off'}`;
  live.innerHTML = `<span class="dot"></span><span>${text === 'ao vivo' ? 'Ao vivo' : text}</span>`;
  paintIcons();
}
function imageSize(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 1280, h: img.naturalHeight || 720 });
    img.onerror = () => resolve({ w: 1280, h: 720 });
    img.src = url;
  });
}
async function openGallery(snapshots, index = 0) {
  if (!snapshots?.length) return;
  const items = await Promise.all(snapshots.map(async (s) => {
    const size = await imageSize(s.url);
    return { src: s.url, width: size.w, height: size.h, alt: s.filename || 'Foto do evento' };
  }));
  const gallery = new PhotoSwipe({ dataSource: items, index, bgOpacity: 0.92, wheelToZoom: true });
  gallery.init();
}

function withEmpresa(url) {
  if (!state.tenantId || url.startsWith('/api/tenants') || url.startsWith('/api/users') || url.startsWith('/api/session') || url.startsWith('/api/login') || url.startsWith('/api/logout')) return url;
  const parsed = new URL(url, location.origin);
  if (!parsed.searchParams.has('empresa')) parsed.searchParams.set('empresa', String(state.tenantId));
  return parsed.pathname + parsed.search;
}

async function api(url, opts) {
  const res = await fetch(withEmpresa(url), opts);
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Faça login para continuar');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${url}`);
  return data;
}

function filterParams() {
  const form = new FormData($('#filters'));
  const p = new URLSearchParams();
  for (const [k, v] of form) {
    if (!v) continue;
    p.set(k, k === 'from' || k === 'to' ? new Date(v).toISOString() : v);
  }
  if (state.deviceId) p.set('deviceId', state.deviceId);
  return p;
}

function deviceMode(d) {
  if (d.device_key?.startsWith('hc:')) return 'Hik-Connect';
  if (d.device_key?.startsWith('hpp:')) return 'Hik-Partner Pro';
  if (d.device_key?.startsWith('iprp:') || d.arc_account) return 'IP Receiver';
  if (d.cloud_serial) return 'Hik-Partner Pro';
  if (d.monitor) return 'Conexão direta';
  if (d.push_token) return 'Envio do DVR';
  return 'E-mail';
}

function deviceLabel(d) {
  return d.alias || d.name || d.device_name || d.ip || d.device_ip || 'Equipamento';
}

function eventCard(e, isNew = false) {
  const img = e.snapshots?.[0];
  const cat = state.categories[e.category]?.label || e.category;
  const div = document.createElement('div');
  div.className = `event ${e.severity} ${e.category || ''}${e.acknowledged ? ' acked' : ''}${isNew ? ' new' : ''}`;
  div.dataset.id = e.id;
  const when = e.event_time ? fmt(e.event_time) : (e.event_time_raw || fmt(e.received_at));
  div.innerHTML = `
    <div class="event-main info">
      <div class="thumb" ${img ? `style="background-image:url('${esc(img.url)}')"` : ''} title="${img ? 'Ampliar foto' : 'Sem imagem'}">
        ${img && e.snapshots.length > 1 ? `<span class="count">${e.snapshots.length}</span>` : ''}
      </div>
      <div>
        <div class="title">${esc(e.event_type)}</div>
        <div class="meta">#${e.id}${e.channel ? ` · ${esc(e.channel)}` : ''}${e.camera_name ? ` · ${esc(e.camera_name)}` : ''}${e.snapshots?.length > 1 ? ` · ${e.snapshots.length} fotos` : ''}</div>
        <div class="chips"><span class="badge ${e.severity}">${esc(cat)}</span>${moniBadge(e)}</div>
      </div>
    </div>
    <div class="place" title="${esc(e.device_alias || e.device_name || e.sender_ip || '')}">${esc(e.device_alias || e.device_name || e.sender_ip || '-')}</div>
    <div class="when">${esc(when)}</div>
    <div class="actions">
      ${e.acknowledged ? '<span class="badge ok">Reconhecido</span>' : `<button class="ack">${icon('check')}Reconhecer</button>`}
    </div>`;
  div.querySelector('.thumb').addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (e.snapshots?.length) openGallery(e.snapshots);
    else openViewer(e);
  });
  div.querySelector('.info').addEventListener('click', (ev) => {
    if (ev.target.closest('button, .thumb')) return;
    openViewer(e);
  });
  div.querySelector('.ack')?.addEventListener('click', async () => {
    await api(`/api/events/${e.id}/ack`, { method: 'POST' });
    e.acknowledged = 1;
    div.replaceWith(eventCard(e));
    paintIcons();
    loadDevices();
  });
  return div;
}

const MONI_LABEL = { pending: 'Moni: na fila', sent: 'Moni: enviado', error: 'Moni: falhou', skipped: 'Moni: conta desarmada' };

function moniBadge(e) {
  if (!e.moni_status) return '';
  return `<span class="badge moni ${esc(e.moni_status)}" title="${esc(e.moni_error || '')}">${esc(MONI_LABEL[e.moni_status] || e.moni_status)}</span>`;
}

function openViewer(e) {
  $('#viewer-body').innerHTML = `
    <h3>${esc(e.event_type)} <span class="badge ${e.severity}">${esc(SEVERITY_LABEL[e.severity])}</span> ${moniBadge(e)}
      <button type="button" class="secondary moni-send">${e.moni_status === 'sent' ? 'Reenviar ao Moni' : 'Enviar ao Moni'}</button></h3>
    ${e.moni_error ? `<p class="form-msg error">Moni: ${esc(e.moni_error)}</p>` : ''}
    <p class="meta">${esc(e.device_alias || e.device_name || '')} ${e.device_serial ? `(S/N ${esc(e.device_serial)})` : ''} · IP ${esc(e.device_ip || e.sender_ip)}
      ${e.channel ? ` · canal ${esc(e.channel)}` : ''} ${e.camera_name ? ` · ${esc(e.camera_name)}` : ''}</p>
    <p class="meta">Evento: ${esc(e.event_time ? fmt(e.event_time) : e.event_time_raw || '-')} · Recebido: ${fmt(e.received_at)}</p>
    ${e.snapshots.length ? `<div class="pager">
      <button type="button" class="secondary shot-prev" ${e.snapshots.length < 2 ? 'disabled' : ''}>Anterior</button>
      <img class="shot" data-index="0" src="${esc(e.snapshots[0].url)}" alt="${esc(e.snapshots[0].filename)}" />
      <button type="button" class="secondary shot-next" ${e.snapshots.length < 2 ? 'disabled' : ''}>Próxima</button>
      <span class="shot-page">1 / ${e.snapshots.length}</span>
    </div>` : '<p class="meta">Este evento não veio com imagem.</p>'}
    <pre>${esc(e.subject)}\n\n${esc(e.body)}</pre>`;
  const btn = $('#viewer-body .moni-send');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await postJson(`/api/events/${e.id}/moni`, {});
      openViewer(await api(`/api/events/${e.id}`));
      loadEvents();
    } catch (err) {
      alert(`Não foi possível enviar ao Moni: ${err.message}`);
      btn.disabled = false;
    }
  };
  const shot = $('#viewer-body img.shot');
  if (shot) {
    let index = 0;
    const show = (next) => {
      index = (next + e.snapshots.length) % e.snapshots.length;
      shot.src = e.snapshots[index].url;
      shot.alt = e.snapshots[index].filename || '';
      shot.dataset.index = String(index);
      $('#viewer-body .shot-page').textContent = `${index + 1} / ${e.snapshots.length}`;
    };
    $('#viewer-body .shot-prev').onclick = () => show(index - 1);
    $('#viewer-body .shot-next').onclick = () => show(index + 1);
    shot.onclick = () => openGallery(e.snapshots, index);
  }
  $('#viewer').showModal();
  paintIcons();
}

function addSetorRow(canal, setor, name = '') {
  const row = document.createElement('div');
  row.className = 'row setor-row';
  row.innerHTML = `<label>Canal D<input class="setor-canal" type="number" min="1" max="256" value="${esc(canal)}" /></label>
    <span class="setor-name" title="${esc(name)}">${esc(name)}</span>
    <label>Setor no Moni<input class="setor-valor" type="number" min="0" max="999" value="${esc(setor)}" /></label>
    <button type="button" class="secondary setor-remove" title="Remover canal">✕</button>`;
  row.querySelector('.setor-remove').onclick = () => row.remove();
  $('#moni-setor-rows').append(row);
}

function renderSetores(d, cameras) {
  let saved = {};
  try { saved = JSON.parse(d.moni_setores || '{}'); } catch {}
  const byChannel = new Map();
  for (const cam of Array.isArray(cameras) ? cameras : []) if (cam.channel) byChannel.set(Number(cam.channel), cam.name || '');
  for (const n of Object.keys(saved).map(Number).filter(Boolean)) if (!byChannel.has(n)) byChannel.set(n, '');
  $('#moni-setor-rows').replaceChildren();
  const list = [...byChannel.keys()].sort((a, b) => a - b);
  if (!list.length) addSetorRow('', '');
  else for (const n of list) addSetorRow(n, saved[String(n)] ?? n, byChannel.get(n));
}

function collectSetores() {
  const map = {};
  for (const row of document.querySelectorAll('#moni-setor-rows .setor-row')) {
    const canal = Number(row.querySelector('.setor-canal').value);
    const setor = row.querySelector('.setor-valor').value.trim();
    if (canal > 0 && setor !== '') map[String(canal)] = Number(setor);
  }
  return map;
}

async function openMoniLink(d) {
  const form = $('#moni-link-form');
  form.id.value = d.id;
  form.cliente.value = d.moni_cliente || '';
  form.particao.value = d.moni_particao || '';
  form.empresa.value = d.moni_empresa ?? '';
  form.conjunto.value = d.moni_conjunto ?? '';
  $('#moni-link-name').textContent = deviceLabel(d);
  $('#moni-link-msg').textContent = '';
  $('#moni-unlink').hidden = !d.moni_cliente;
  $('#moni-setor-rows').innerHTML = '<p class="hint">Carregando canais…</p>';
  $('#moni-link-dialog').showModal();
  const cameras = await api(`/api/devices/${d.id}/channels`).catch(() => []);
  renderSetores(d, cameras);
  form.cliente.focus();
}

async function saveMoniLink(body) {
  const form = $('#moni-link-form');
  await api(`/api/devices/${form.id.value}/moni`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  $('#moni-link-dialog').close();
  loadDevices();
}

function setupMoniLink() {
  const form = $('#moni-link-form');
  $('#moni-link-cancel').onclick = () => $('#moni-link-dialog').close();
  $('#moni-unlink').onclick = () => saveMoniLink({ cliente: '' });
  $('#moni-add-setor').onclick = () => addSetorRow('', '');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!form.cliente.value.trim()) {
      $('#moni-link-msg').textContent = 'Informe a conta do cliente no Moni';
      $('#moni-link-msg').className = 'form-msg error';
      return;
    }
    await saveMoniLink({
      cliente: form.cliente.value, particao: form.particao.value, empresa: form.empresa.value, conjunto: form.conjunto.value,
      setores: collectSetores(),
    });
  });
}

function renderMoni(s) {
  const el = $('#moni-status');
  el.innerHTML = s.enabled
    ? `<span class="ok-text">● Envio ativado</span> · ${s.sent} enviado(s) nesta sessão · último: ${fmt(s.lastSentAt)}${s.pending ? ` · ${s.pending} na fila` : ''}${s.failed ? ` · ${s.failed} desistido(s)` : ''}${s.lastError ? `<br><span class="warn">Último erro: ${esc(s.lastError)}</span>` : ''}`
    : 'Envio desativado.';
  const form = $('#moni-form');
  if (form.dataset.dirty) return;
  form.url.value = s.url || '';
  form.username.value = s.username || '';
  form.password.value = '';
  form.password.placeholder = s.hasPassword ? '•••••••• (mantida)' : '';
  form.empresa.value = s.empresa || '';
  form.conjunto.value = s.conjunto || '';
  form.photoBase.value = s.photoBase || s.suggestedPhotoBase || '';
  form.enabled.checked = s.enabled;
  const codeFields = [...Object.entries(state.categories), ['line_crossing', { label: 'Cruzamento de linha' }]];
  $('#moni-codes').innerHTML = codeFields
    .map(([k, v]) => `<label>${esc(v.label)}<input data-cat="${esc(k)}" value="${esc(s.codes?.[k] || '')}" maxlength="10" /></label>`)
    .join('');
}

function moniFormData() {
  const form = $('#moni-form');
  const codes = Object.fromEntries([...form.querySelectorAll('[data-cat]')].map((i) => [i.dataset.cat, i.value.trim()]));
  return {
    url: form.url.value, username: form.username.value, password: form.password.value || undefined,
    empresa: form.empresa.value, conjunto: form.conjunto.value, photoBase: form.photoBase.value,
    enabled: form.enabled.checked, codes,
  };
}

function setupMoniDialog() {
  const form = $('#moni-form');
  const msg = (text, kind = '') => { $('#moni-msg').textContent = text; $('#moni-msg').className = `form-msg ${kind}`; };
  $('#moni-open').onclick = async () => {
    delete form.dataset.dirty;
    msg('');
    $('#moni-dialog').showModal();
    renderMoni(await api('/api/moni'));
  };
  $('#moni-close').onclick = () => $('#moni-dialog').close();
  form.addEventListener('input', () => { form.dataset.dirty = '1'; });
  $('#moni-test').onclick = async () => {
    msg('Testando a conexão com o Moni…');
    try {
      const r = await postJson('/api/moni/test', moniFormData());
      msg(`Conectado ao Moni (versão ${r.versao}).`, 'ok');
    } catch (err) {
      msg(err.message, 'error');
    }
  };
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    msg(form.enabled.checked ? 'Testando e salvando…' : 'Salvando…');
    try {
      const s = await postJson('/api/moni', moniFormData());
      delete form.dataset.dirty;
      renderMoni(s);
      msg(s.enabled ? 'Salvo. Os eventos dos equipamentos vinculados passam a ir para o Moni.' : 'Salvo (envio desativado).', 'ok');
    } catch (err) {
      msg(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function loadEvents() {
  const p = filterParams();
  p.set('limit', PAGE_SIZE);
  p.set('offset', state.offset);
  const { total, items } = await api(`/api/events?${p}`);
  state.total = total;
  const box = $('#events');
  box.replaceChildren(...items.map((e) => eventCard(e)));
  if (!items.length) box.innerHTML = '<div class="empty">Nenhum evento encontrado.</div>';
  paintIcons();
  const page = Math.floor(state.offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  $('#page-info').textContent = `Página ${page} de ${pages} · ${total} evento(s)`;
  $('#prev').disabled = state.offset === 0;
  $('#next').disabled = state.offset + PAGE_SIZE >= total;
}

async function loadDevices() {
  state.devices = await api('/api/devices');
  renderDevices();
  if ($('#config-dialog')?.open) renderConfigDevices();
}

function renderConfigAccounts(accounts = []) {
  const sel = $('#config-account');
  const current = sel.value;
  const names = accounts.length ? accounts.map((a) => a.account) : [...new Set(state.devices.map((d) => d.hc_account).filter(Boolean))];
  sel.replaceChildren(new Option('Todas as contas', ''), ...names.map((name) => new Option(name, name)), new Option('Sem conta Hik-Connect', '__none__'));
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
}

function renderConfigDevices() {
  const terms = normalize($('#config-search').value).split(/\s+/).filter(Boolean);
  const account = $('#config-account').value;
  const unlinked = $('#config-unlinked').checked;
  let list = state.devices;
  if (account === '__none__') list = list.filter((d) => !d.hc_account);
  else if (account) list = list.filter((d) => d.hc_account === account);
  if (unlinked) list = list.filter((d) => !d.moni_cliente);
  if (terms.length) list = list.filter((d) => deviceMatches(d, terms));
  $('#config-count').textContent = `${list.length} de ${state.devices.length}`;
  const box = $('#config-list');
  if (!list.length) {
    box.innerHTML = '<p class="hint">Nenhum equipamento neste filtro.</p>';
    return;
  }
  box.replaceChildren(...list.map((d) => {
    const row = document.createElement('div');
    row.className = 'config-row';
    row.innerHTML = `<div><b>${esc(deviceLabel(d))}</b><div class="meta">${d.serial ? `S/N ${esc(d.serial)}` : esc(d.device_key || '')}</div></div>
      <div class="meta">${esc(d.hc_account || 'Sem conta Hik-Connect')}</div>
      <div>${d.moni_cliente ? `<span class="chip ok">Moni ${esc(d.moni_cliente)}/${esc(d.moni_particao || '01')}</span>` : '<span class="chip">Sem vínculo</span>'}</div>
      <button type="button" class="secondary">${icon('settings')}Configurar</button>`;
    row.querySelector('button').onclick = () => openMoniLink(d);
    return row;
  }));
  paintIcons();
}

async function openConfigDialog() {
  $('#config-msg').textContent = '';
  $('#config-dialog').showModal();
  await loadDevices();
  renderConfigAccounts();
  renderConfigDevices();
  $('#config-msg').textContent = 'Atualizando em qual conta do Hik-Connect cada equipamento está…';
  try {
    const r = await postJson('/api/hikconnect/membership', {});
    renderConfigAccounts(r.accounts || []);
    await loadDevices();
    const failed = (r.accounts || []).filter((a) => a.error);
    $('#config-msg').textContent = failed.length ? failed.map((a) => `${a.account}: ${a.error}`).join(' · ') : '';
    $('#config-msg').className = failed.length ? 'form-msg error' : 'form-msg';
  } catch (err) {
    $('#config-msg').textContent = err.message;
    $('#config-msg').className = 'form-msg error';
  }
}

function setupConfigDialog() {
  $('#config-open').onclick = openConfigDialog;
  $('#config-close').onclick = () => $('#config-dialog').close();
  $('#config-search').addEventListener('input', renderConfigDevices);
  $('#config-account').addEventListener('change', renderConfigDevices);
  $('#config-unlinked').addEventListener('change', renderConfigDevices);
}

function deviceMatches(d, terms) {
  const text = normalize([d.alias, d.name, d.serial, d.cloud_serial, d.model, d.host, d.ip, d.arc_account, d.moni_cliente].join(' '));
  return terms.every((t) => text.includes(t));
}

function renderDevices() {
  const ul = $('#devices');
  const count = $('#device-count');
  if (!state.devices.length) {
    count.textContent = '';
    ul.innerHTML = '<li class="meta">Nenhum equipamento enviou eventos ainda.</li>';
    return;
  }
  const terms = normalize($('#device-search').value).split(/\s+/).filter(Boolean);
  const unlinked = $('#device-unlinked').checked;
  let list = unlinked ? state.devices.filter((d) => !d.moni_cliente) : state.devices;
  const base = list.length;
  if (terms.length) list = list.filter((d) => deviceMatches(d, terms));
  count.textContent = unlinked && !terms.length ? `${list.length}`
    : terms.length || unlinked ? `${list.length}/${unlinked ? base : state.devices.length}`
    : `${state.devices.length}`;
  if (!list.length) {
    ul.innerHTML = '<li class="meta">Nenhum equipamento encontrado.</li>';
    return;
  }
  ul.replaceChildren(
    ...list.map((d) => {
      const li = document.createElement('li');
      li.className = `device${state.deviceId === d.id ? ' active' : ''}`;
      const lastCat = state.categories[d.last_category];
      const channels = d.channels ? Object.entries(JSON.parse(d.channels)) : [];
      const open = state.deviceId === d.id;
      li.innerHTML = `
        <div class="device-top">
          <div class="name">${esc(deviceLabel(d))} <button class="rename" title="Renomear">${icon('pencil')}</button></div>
          ${d.open_critical ? `<span class="badge critical">${d.open_critical}</span>` : '<span class="badge ok">OK</span>'}
        </div>
        <div class="device-sub">${d.total_events} evento(s) · ${esc(deviceMode(d))}${d.moni_cliente ? ` · Moni ${esc(d.moni_cliente)}` : ''}</div>
        <div class="device-sub">${esc(d.last_event_type || 'Sem eventos')}${lastCat ? ` · ${esc(lastCat.label)}` : ''}</div>
        <div class="device-detail${open ? '' : ' hidden'}">
          <div class="meta">${d.model ? `${esc(d.model)}<br>` : ''}${d.serial ? `S/N ${esc(d.serial)}<br>` : ''}IP ${esc(d.host || d.ip || '-')}${d.port && d.port !== 80 ? `:${d.port}` : ''}</div>
          ${d.monitor || d.push_token ? `<div class="status ${esc(d.status)}">● ${esc(STATUS_LABEL[d.status] || d.status)}${d.status_detail ? ` — ${esc(d.status_detail)}` : ''}</div>` : ''}
          ${channels.length && d.monitor ? `<div class="channels">${channels.map(([id, c]) => c.analog
            ? `<span class="unknown" title="${esc(c.name || '')} (analógico: o DVR não informa o sinal)">${esc(id)}</span>`
            : `<span class="${c.online ? '' : 'off'}" title="${esc(c.ip || '')} ${esc(c.detail || '')}">D${esc(id)}</span>`).join('')}</div>` : ''}
          <div class="tools">
            <button class="secondary edit">Editar</button>
            <button class="secondary moni-link" title="Vincular a conta, partição e empresa do Moni">Moni</button>
            ${d.push_token && !d.monitor ? '<button class="secondary push">URL / configurar DVR</button>' : ''}
            ${d.cloud_serial || (d.host && (d.monitor || d.push_token)) ? '<button class="secondary notif" title="Liga no DVR o aviso dos eventos para o MonitSec">Ativar notificações</button>' : ''}
            <button class="secondary remove">Remover</button>
          </div>
        </div>`;
      li.addEventListener('click', (ev) => {
        if (ev.target.closest('button')) return;
        setDeviceFilter(state.deviceId === d.id ? null : d.id);
      });
      li.querySelector('.edit').addEventListener('click', () => openDeviceForm(d));
      li.querySelector('.moni-link').addEventListener('click', () => openMoniLink(d));
      li.querySelector('.notif')?.addEventListener('click', (ev) => setupNotifications(d, ev.target));
      li.querySelector('.push')?.addEventListener('click', () => openPushDialog(d.id));
      li.querySelector('.remove').addEventListener('click', async () => {
        if (!confirm(`Remover "${deviceLabel(d)}"? Os eventos já recebidos são mantidos.`)) return;
        await api(`/api/devices/${d.id}`, { method: 'DELETE' });
        if (state.deviceId === d.id) setDeviceFilter(null);
        else loadDevices();
      });
      li.querySelector('.rename').addEventListener('click', async () => {
        const alias = prompt('Nome para este equipamento:', d.alias || d.name || '');
        if (alias === null) return;
        await api(`/api/devices/${d.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias }) });
        loadDevices();
      });
      return li;
    })
  );
  paintIcons();
}

async function postJson(url, body) {
  const res = await fetch(withEmpresa(url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Faça login para continuar');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
  return data;
}

function formMsg(text, kind = '') {
  const p = $('#device-form-msg');
  p.textContent = text;
  p.className = `form-msg ${kind}`;
}

function openDeviceForm(d = null) {
  const form = $('#device-form');
  form.reset();
  form.id.value = d?.id || '';
  form.alias.value = d?.alias || '';
  form.host.value = d?.host || d?.ip || '';
  form.port.value = d?.port || 80;
  form.username.value = d?.username || 'admin';
  form.password.placeholder = d?.host ? '(manter a senha atual)' : '';
  form.mode.value = d?.monitor ? 'isapi' : 'push';
  $('#device-form-title').textContent = d ? `Editar ${deviceLabel(d)}` : 'Adicionar DVR / NVR';
  formMsg('');
  updateModeFields();
  $('#device-dialog').showModal();
}

function updateModeFields() {
  const push = $('#device-form').mode.value === 'push';
  document.querySelectorAll('.push-only').forEach((el) => el.classList.toggle('hidden', !push));
}

function pushMsg(text, kind = '') {
  const p = $('#push-msg');
  p.textContent = text;
  p.className = `form-msg ${kind}`;
}

async function openPushDialog(id) {
  const d = state.devices.find((x) => x.id === id) || (await api('/api/devices')).find((x) => x.id === id);
  const [{ pushUrl }, cfg] = await Promise.all([api(`/api/devices/${id}/push-url`), api('/api/config')]);
  const u = new URL(pushUrl);
  $('#push-device-name').textContent = d ? `— ${deviceLabel(d)}` : '';
  $('#push-url').value = pushUrl;
  $('#push-public-warn').textContent = cfg.publicConfigured
    ? ''
    : `Atenção: o endereço público ainda não foi definido (PUBLIC_PUSH_URL no .env). A URL abaixo usa o IP local e só funciona para DVRs na mesma rede/VPN.`;
  $('#push-public-warn').className = cfg.publicConfigured ? 'hint' : 'hint warn';
  $('#push-fields').innerHTML = [
    ['Protocolo', u.protocol === 'https:' ? 'HTTPS' : 'HTTP'],
    ['Endereço / domínio', u.hostname],
    ['Porta', u.port || (u.protocol === 'https:' ? '443' : '80')],
    ['URL / caminho', u.pathname],
    ['Autenticação', 'nenhuma'],
  ].map(([k, v]) => `<li>${k}: <code>${esc(v)}</code></li>`).join('');
  const auto = $('#push-auto');
  auto.classList.toggle('hidden', !d?.host);
  auto.onclick = async () => {
    pushMsg('Configurando o DVR…');
    auto.disabled = true;
    try {
      const r = await postJson(`/api/devices/${id}/push-setup`, {});
      pushMsg(`DVR configurado: ${r.applied.protocol} ${r.applied.host}:${r.applied.port}${r.applied.path}. Agora use "Ativar notificações" para escolher os eventos.`, 'ok');
    } catch (err) {
      pushMsg(err.message, 'error');
    } finally {
      auto.disabled = false;
    }
  };
  pushMsg('');
  $('#push-dialog').showModal();
}

function deviceFormData() {
  const data = Object.fromEntries(new FormData($('#device-form')));
  if (!data.id) delete data.id;
  return data;
}

async function setupNotifications(d, btn) {
  const includeMotion = confirm(
    'Vou ligar no DVR o envio de: perda de vídeo, canal inválido, sabotagem, HD, rede e acesso ilegal.\n\n' +
      'Incluir também DETECÇÃO DE MOVIMENTO de todos os canais? (pode gerar muitos eventos)\n\nOK = incluir movimento · Cancelar = sem movimento'
  );
  btn.disabled = true;
  btn.textContent = 'Configurando…';
  try {
    const r = await postJson(`/api/devices/${d.id}/setup-notifications`, { includeMotion });
    alert(`Pronto!\n\nAtivados agora: ${r.updated.length}\nJá estavam ativos: ${r.already.length}\nNão suportados pelo equipamento: ${r.unsupported.length}`);
  } catch (err) {
    alert(`Falha: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ativar notificações';
  }
}

function renderDc09(s) {
  const el = $('#dc09-status');
  if (!s.enabled) {
    el.textContent = 'Receptor desativado.';
    el.className = 'hint warn';
  } else if (!s.listening) {
    el.textContent = s.error ? `Não está escutando: ${s.error}` : 'Iniciando…';
    el.className = 'hint warn';
  } else {
    const conns = s.connections.length
      ? `Conectado: ${s.connections.map((c) => esc(c.ip)).join(', ')}`
      : 'Nenhum IP Receiver Pro conectado no momento';
    el.innerHTML = `● Escutando em <b>${esc(s.localIp || '')}:${s.port}</b> · ${conns} · ${s.received} mensagem(ns) recebida(s) · última: ${fmt(s.lastMessageAt)}`;
    el.className = s.connections.length ? 'hint ok-text' : 'hint';
  }
  const form = $('#dc09-form');
  if (!form.dataset.dirty) {
    form.enabled.checked = s.enabled;
    form.port.value = s.port;
  }
  for (const id of ['#dc09-ip', '#dc09-ip2']) if (s.localIp) $(id).textContent = s.localIp;
  $('#dc09-port').textContent = s.port;
  $('#dc09-last').textContent = s.lastMessage || 'Nenhuma mensagem ainda.';
  if (s.accounts) {
    $('#dc09-accounts').innerHTML = s.accounts.length
      ? s.accounts.map((d) => `<div class="cloud-item"><div class="grow"><b>${esc(d.alias || d.name)}</b>
          <div class="meta">Conta ${esc(d.arc_account)} · ${d.total_events} evento(s) · último contato ${fmt(d.last_seen)}</div></div></div>`).join('')
      : '<p class="hint">Nenhuma conta recebida ainda. Cada conta (account ID) repassada pelo IP Receiver Pro aparece aqui e na lista de equipamentos.</p>';
  }
}

function hcAccountStatus(a) {
  if (a.error) return `<span class="hint warn">Erro: ${esc(a.error)}</span>`;
  if (!a.connected) return '<span class="hint">Ainda não consultada</span>';
  return `<span class="hint ok-text">● Conectada${a.devices != null ? ` · ${a.devices} equipamento(s) na conta` : ''} · ${a.imported || 0} alarme(s) importado(s) · último importado: ${fmt(a.lastEventAt)} · mais recente na conta: ${fmt(a.newestAlarmAt)}</span>`;
}

function hcAccountRow(a = {}) {
  const div = document.createElement('div');
  div.className = 'hc-account';
  div.innerHTML = `<div class="row">
      <label>E-mail ou usuário<input name="account" value="${esc(a.account || '')}" autocomplete="off" /></label>
      <label>Senha<input name="password" type="password" autocomplete="new-password" placeholder="${a.hasPassword ? '•••••••• (mantida)' : ''}" /></label>
      <button type="button" class="secondary hc-remove" title="Remover conta">Remover</button>
    </div>
    <div class="hc-state">${a.account ? hcAccountStatus(a) : ''}</div>
    ${a.account && a.hasPassword ? `<div class="row">
      <button type="button" class="secondary hc-list">Ver equipamentos da conta</button>
      <button type="button" class="secondary hc-sync">Sincronizar conta</button>
    </div>` : ''}`;
  div.querySelector('.hc-list')?.addEventListener('click', () => showHcDevices(a.account));
  div.querySelector('.hc-sync')?.addEventListener('click', () => syncHc(a.account, div.querySelector('.hc-sync')));
  div.querySelector('.hc-remove').onclick = () => {
    div.remove();
    $('#hc-form').dataset.dirty = '1';
  };
  return div;
}

function renderHikConnect(s) {
  const form = $('#hc-form');
  if (form.dataset.dirty) {
    for (const row of form.querySelectorAll('.hc-account')) {
      const a = s.accounts.find((x) => x.account === row.querySelector('[name=account]').value.trim());
      if (a) row.querySelector('.hc-state').innerHTML = hcAccountStatus(a);
    }
    return;
  }
  const box = $('#hc-accounts');
  box.replaceChildren(...(s.accounts.length ? s.accounts : [{}]).map(hcAccountRow));
  form.enabled.checked = s.enabled;
  form.includeMotion.checked = s.includeMotion;
  filterHcAccounts();
}

function filterHcAccounts() {
  const terms = normalize($('#hc-account-search').value).split(/\s+/).filter(Boolean);
  for (const row of $('#hc-accounts').querySelectorAll('.hc-account')) {
    const text = normalize(row.querySelector('[name=account]')?.value || '');
    row.hidden = terms.length > 0 && !terms.every((t) => text.includes(t));
  }
}

function syncSummary(r) {
  if (r.error) return `${r.account}: ${r.error}`;
  return `${r.account}: ${r.added} novo(s) de ${r.total}`;
}

async function syncHc(account, btn) {
  const msg = $('#hc-msg');
  if (btn) btn.disabled = true;
  msg.textContent = account ? `Sincronizando ${account}…` : 'Sincronizando as contas…';
  msg.className = 'form-msg';
  try {
    const r = await postJson('/api/hikconnect/sync', account ? { account } : {});
    const lines = r.accounts ? r.accounts.map(syncSummary) : [syncSummary(r)];
    msg.textContent = lines.join(' · ');
    const failed = r.accounts ? r.accounts.some((x) => x.error) : Boolean(r.error);
    msg.className = failed ? 'form-msg error' : 'form-msg ok';
    loadDevices();
    if (account && !$('#hc-devices-box').hidden && $('#hc-devices-box').dataset.account === account) await showHcDevices(account);
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'form-msg error';
  } finally {
    if (btn) btn.disabled = false;
  }
}

let hcDevices = [];

function visibleHcDevices() {
  const terms = normalize($('#hc-device-search').value).split(/\s+/).filter(Boolean);
  const onlyNew = $('#hc-device-only-new').checked;
  return hcDevices.filter((d) => {
    if (onlyNew && d.deviceId) return false;
    const text = normalize(`${d.name} ${d.serial} ${d.model}`);
    return terms.every((t) => text.includes(t));
  });
}

function renderHcDevices() {
  const list = $('#hc-devices');
  const visible = visibleHcDevices();
  const missing = visible.filter((d) => !d.deviceId);
  const filtered = Boolean($('#hc-device-search').value.trim() || $('#hc-device-only-new').checked);
  $('#hc-device-count').textContent = hcDevices.length ? `${visible.length} de ${hcDevices.length} equipamento(s)` : '';
  $('#hc-add-all').hidden = !hcDevices.some((d) => !d.deviceId);
  $('#hc-add-visible').hidden = !filtered || !missing.length;
  if (!hcDevices.length) {
    list.innerHTML = '<p class="hint">Nenhum equipamento nesta conta.</p>';
    return;
  }
  if (!visible.length) {
    list.innerHTML = '<p class="hint">Nenhum equipamento encontrado com esse filtro.</p>';
    return;
  }
  list.replaceChildren(...visible.map((d) => {
    const row = document.createElement('div');
    row.className = 'cloud-item';
    row.innerHTML = `<div class="grow"><b>${esc(d.name)}</b>
        <div class="meta">${esc(d.model || '')} · S/N ${esc(d.serial)} · ${d.online ? '<span class="ok-text">online</span>' : 'offline'}${d.deviceId ? ' · já no painel' : ''}</div></div>
      ${d.deviceId ? '' : '<button type="button" class="hc-bring">Trazer</button>'}`;
    row.querySelector('.hc-bring')?.addEventListener('click', () => bringHcDevices([d.serial], row.querySelector('.hc-bring')));
    return row;
  }));
}

async function bringHcDevices(serials, btn) {
  const account = $('#hc-devices-box').dataset.account;
  const msg = $('#hc-msg');
  if (btn) btn.disabled = true;
  try {
    const r = await postJson('/api/hikconnect/devices', { account, serials });
    msg.textContent = `${r.added} equipamento(s) colocados no painel.`;
    msg.className = 'form-msg ok';
    loadDevices();
    await showHcDevices(account);
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'form-msg error';
    if (btn) btn.disabled = false;
  }
}

async function showHcDevices(account) {
  const box = $('#hc-devices-box');
  const list = $('#hc-devices');
  const same = box.dataset.account === account && !box.hidden;
  box.hidden = false;
  box.dataset.account = account;
  $('#hc-devices-title').textContent = `Equipamentos da conta ${account}`;
  if (!same) {
    $('#hc-device-search').value = '';
    $('#hc-device-only-new').checked = false;
  }
  list.innerHTML = '<p class="hint">Carregando…</p>';
  $('#hc-device-count').textContent = '';
  try {
    hcDevices = await api(`/api/hikconnect/devices?account=${encodeURIComponent(account)}`);
    renderHcDevices();
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    hcDevices = [];
    list.innerHTML = `<p class="form-msg error">${esc(err.message)}</p>`;
  }
}

async function openHikConnectDialog() {
  $('#hc-devices-box').hidden = true;
  $('#hc-msg').textContent = '';
  $('#hc-account-search').value = '';
  hcDevices = [];
  delete $('#hc-form').dataset.dirty;
  $('#hc-dialog').showModal();
  renderHikConnect(await api('/api/hikconnect'));
}

function setupHikConnectDialog() {
  const form = $('#hc-form');
  $('#hc-open').onclick = openHikConnectDialog;
  $('#hc-close').onclick = () => $('#hc-dialog').close();
  $('#hc-add-all').onclick = () => bringHcDevices(undefined, $('#hc-add-all'));
  $('#hc-add-visible').onclick = () => bringHcDevices(visibleHcDevices().filter((d) => !d.deviceId).map((d) => d.serial), $('#hc-add-visible'));
  $('#hc-device-search').addEventListener('input', renderHcDevices);
  $('#hc-device-only-new').addEventListener('change', renderHcDevices);
  $('#hc-account-search').addEventListener('input', filterHcAccounts);
  $('#hc-sync-all').onclick = () => syncHc('', $('#hc-sync-all'));
  $('#hc-add').onclick = () => {
    form.dataset.dirty = '1';
    $('#hc-account-search').value = '';
    $('#hc-accounts').append(hcAccountRow());
    filterHcAccounts();
  };
  form.addEventListener('input', (ev) => {
    if (ev.target.id === 'hc-account-search') return;
    form.dataset.dirty = '1';
    if (ev.target.name === 'account') filterHcAccounts();
  });
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = $('#hc-msg');
    const btn = form.querySelector('button[type=submit]');
    const accounts = [...form.querySelectorAll('.hc-account')]
      .map((row) => ({ account: row.querySelector('[name=account]').value.trim(), password: row.querySelector('[name=password]').value || undefined }))
      .filter((a) => a.account);
    btn.disabled = true;
    msg.textContent = 'Testando as contas no Hik-Connect…';
    msg.className = 'form-msg';
    try {
      const s = await postJson('/api/hikconnect', { accounts, enabled: form.enabled.checked, includeMotion: form.includeMotion.checked });
      delete form.dataset.dirty;
      renderHikConnect(s);
      msg.textContent = s.enabled ? 'Salvo. Os alarmes novos chegam com foto na lista de eventos.' : 'Salvo (desativado).';
      msg.className = 'form-msg ok';
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'form-msg error';
    } finally {
      btn.disabled = false;
    }
  });
}

function renderIprp(s) {
  const el = $('#iprp-status');
  if (s.error) {
    el.textContent = `Erro: ${s.error}`;
    el.className = 'hint warn';
  } else if (!s.enabled) {
    el.textContent = 'Leitura desativada.';
    el.className = 'hint warn';
  } else if (!s.connected) {
    el.textContent = `Conectando a ${s.host}…`;
    el.className = 'hint';
  } else {
    el.innerHTML = `● Lendo o Event Monitor de <b>${esc(s.host)}</b> a cada 5 s · ${s.imported} alarme(s) importado(s)${s.skipped ? ` · ${s.skipped} ignorado(s) pelos filtros` : ''} · último alarme: ${fmt(s.lastEventAt)}`;
    el.className = 'hint ok-text';
  }
  const form = $('#iprp-form');
  if (!form.dataset.dirty) {
    form.host.value = s.host || '';
    form.username.value = s.username || '';
    form.password.value = '';
    form.password.placeholder = s.hasPassword ? '•••••••• (mantida)' : '';
    form.enabled.checked = s.enabled;
    form.includeMotion.checked = s.includeMotion;
    form.onlyKnown.checked = s.onlyKnown;
  }
}

async function openDc09Dialog() {
  $('#dc09-msg').textContent = '';
  $('#iprp-msg').textContent = '';
  delete $('#dc09-form').dataset.dirty;
  delete $('#iprp-form').dataset.dirty;
  $('#dc09-dialog').showModal();
  const [s, i] = await Promise.all([api('/api/dc09'), api('/api/iprp')]);
  renderDc09(s);
  renderIprp(i);
}

function setupDc09Dialog() {
  $('#dc09-open').onclick = openDc09Dialog;
  $('#dc09-close').onclick = () => $('#dc09-dialog').close();
  $('#dc09-form').addEventListener('input', (ev) => { ev.currentTarget.dataset.dirty = '1'; });
  $('#iprp-form').addEventListener('input', (ev) => { ev.currentTarget.dataset.dirty = '1'; });
  $('#iprp-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const msg = $('#iprp-msg');
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    msg.textContent = form.enabled.checked ? 'Testando acesso ao IP Receiver Pro…' : '';
    msg.className = 'form-msg';
    try {
      const s = await postJson('/api/iprp', {
        host: form.host.value,
        username: form.username.value,
        password: form.password.value || undefined,
        enabled: form.enabled.checked,
        includeMotion: form.includeMotion.checked,
        onlyKnown: form.onlyKnown.checked,
      });
      delete form.dataset.dirty;
      renderIprp(s);
      msg.textContent = s.enabled ? 'Salvo. Os alarmes novos passam a aparecer na lista de eventos.' : 'Leitura desativada.';
      msg.className = 'form-msg ok';
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'form-msg error';
    } finally {
      btn.disabled = false;
    }
  });
  $('#dc09-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const msg = $('#dc09-msg');
    try {
      const s = await postJson('/api/dc09', { enabled: form.enabled.checked, port: Number(form.port.value) });
      delete form.dataset.dirty;
      renderDc09(s);
      msg.textContent = s.enabled ? (s.listening ? `Receptor escutando na porta ${s.port}.` : `Falha: ${s.error || 'não iniciou'}`) : 'Receptor desativado.';
      msg.className = `form-msg ${s.enabled && !s.listening ? 'error' : 'ok'}`;
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'form-msg error';
    }
  });
}

function cloudMsg(text, kind = '') {
  const p = $('#cloud-msg');
  p.textContent = text;
  p.className = `form-msg ${kind}`;
}

async function loadCloudStatus() {
  const s = await api('/api/cloud/status');
  const el = $('#cloud-status');
  if (!s.configured) {
    el.textContent = 'Não configurado: preencha as credenciais da OpenAPI abaixo.';
    el.className = 'hint warn';
  } else {
    el.textContent = s.connected
      ? `Conectado (${s.areaDomain}). ${s.consumeAlarms
          ? `Fila de alarmes: ${s.subscribed === true ? 'assinada' : s.subscribed || 'pendente'}. Última leitura: ${fmt(s.lastPollAt)}`
          : 'Fila de alarmes desativada (só equipamentos, online/offline e canais).'}${s.error ? ` · Erro: ${s.error}` : ''}`
      : `Desconectado${s.error ? `: ${s.error}` : ''}`;
    el.className = s.connected && !s.error ? 'hint' : 'hint warn';
  }
  return s;
}

let cloudDevices = [];
const cloudSelected = new Map();

const normalize = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function renderCloudDevices() {
  const box = $('#cloud-list');
  const terms = normalize($('#cloud-search').value).split(/\s+/).filter(Boolean);
  const onlyNew = $('#cloud-only-new').checked;
  const visible = cloudDevices.filter((d) => {
    if (onlyNew && d.imported) return false;
    const text = normalize(`${d.name} ${d.serial} ${d.model} ${d.site}`);
    return terms.every((t) => text.includes(t));
  });
  $('#cloud-count').textContent =
    `${visible.length} de ${cloudDevices.length} equipamento(s)` + (cloudSelected.size ? ` · ${cloudSelected.size} selecionado(s)` : '');
  if (!visible.length) {
    box.innerHTML = `<p class="hint">${cloudDevices.length ? 'Nenhum equipamento encontrado com esse filtro.' : 'Nenhum equipamento autorizado para esta conta.'}</p>`;
    return;
  }
  box.replaceChildren(
    ...visible.map((d) => {
      const row = document.createElement('label');
      row.className = 'cloud-item';
      row.innerHTML = `
        <input type="checkbox" ${d.imported || !d.serial ? 'disabled' : ''} ${cloudSelected.has(d.serial) ? 'checked' : ''} />
        <div class="grow"><b>${esc(d.name || d.serial)}</b>
          <div class="meta">${esc(d.model || '')} · S/N ${esc(d.serial || '?')}${d.site ? ` · ${esc(d.site)}` : ''}</div></div>
        ${d.imported ? '<span class="badge ok">Importado</span>' : d.online === false ? '<span class="badge critical">Offline</span>' : d.online ? '<span class="badge ok">Online</span>' : ''}`;
      row.querySelector('input').onchange = (ev) => {
        if (ev.target.checked) cloudSelected.set(d.serial, { serial: d.serial, name: d.name, model: d.model });
        else cloudSelected.delete(d.serial);
        renderCloudDevices();
      };
      return row;
    })
  );
}

async function loadCloudDevices() {
  const box = $('#cloud-list');
  box.innerHTML = '<p class="hint">Carregando equipamentos da nuvem…</p>';
  try {
    cloudDevices = await api('/api/cloud/devices');
    for (const serial of cloudSelected.keys()) {
      if (!cloudDevices.some((d) => d.serial === serial && !d.imported)) cloudSelected.delete(serial);
    }
    renderCloudDevices();
  } catch (err) {
    box.innerHTML = `<p class="form-msg error">${esc(err.message)}</p>`;
  }
}

async function loadCloudSettings() {
  const s = await api('/api/cloud/settings');
  const form = $('#cloud-settings-form');
  form.appKey.value = s.appKey;
  form.secretKey.value = '';
  form.secretKey.placeholder = s.hasSecret ? '•••••••• (mantida — preencha só para trocar)' : '';
  form.baseUrl.value = s.baseUrl;
  form.consumeAlarms.checked = s.consumeAlarms;
  $('#cloud-settings').open = !s.appKey;
}

async function openCloudDialog() {
  cloudMsg('');
  $('#cloud-dialog').showModal();
  const [s] = await Promise.all([loadCloudStatus(), loadCloudSettings()]);
  if (s.configured) loadCloudDevices();
  else $('#cloud-list').innerHTML = '';
}

function setupCloudDialog() {
  $('#cloud-import').onclick = openCloudDialog;
  $('#cloud-close').onclick = () => $('#cloud-dialog').close();
  $('#cloud-refresh').onclick = () => { loadCloudStatus(); loadCloudDevices(); };
  $('#cloud-search').addEventListener('input', renderCloudDevices);
  $('#cloud-only-new').addEventListener('change', renderCloudDevices);
  $('#cloud-select-visible').onclick = () => {
    for (const input of document.querySelectorAll('#cloud-list input:not(:disabled):not(:checked)')) {
      input.checked = true;
      input.dispatchEvent(new Event('change'));
    }
  };
  $('#cloud-settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    cloudMsg('Testando login no Hik-Partner Pro…');
    try {
      const r = await postJson('/api/cloud/settings', Object.fromEntries(new FormData(ev.target)));
      cloudMsg(`Credenciais salvas. Conectado em ${r.areaDomain}.`, 'ok');
      $('#cloud-settings').open = false;
      await Promise.all([loadCloudStatus(), loadCloudSettings()]);
      loadCloudDevices();
    } catch (err) {
      cloudMsg(err.message, 'error');
    }
  });
  $('#cloud-do-import').onclick = async () => {
    const devices = [...cloudSelected.values()];
    if (!devices.length) return cloudMsg('Selecione ao menos um equipamento.', 'error');
    cloudMsg('Importando…');
    try {
      const r = await postJson('/api/cloud/import', { devices });
      cloudSelected.clear();
      cloudMsg(`${r.imported} equipamento(s) importado(s). Use "Ativar notificações" em cada um para ligar os eventos no DVR.`, 'ok');
      loadDevices();
      loadCloudDevices();
    } catch (err) {
      cloudMsg(err.message, 'error');
    }
  };
}

function setupDeviceForm() {
  const form = $('#device-form');
  $('#add-device').onclick = () => openDeviceForm();
  $('#device-cancel').onclick = () => $('#device-dialog').close();
  form.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', updateModeFields));
  $('#push-close').onclick = () => $('#push-dialog').close();
  $('#push-copy').onclick = () => {
    navigator.clipboard?.writeText($('#push-url').value);
    pushMsg('URL copiada.', 'ok');
  };
  $('#device-test').onclick = async () => {
    formMsg('Testando conexão…');
    try {
      const info = await postJson('/api/devices/test', deviceFormData());
      formMsg(`Conectado: ${info.name} · ${info.model} · firmware ${info.firmware}`, 'ok');
    } catch (err) {
      formMsg(err.message, 'error');
    }
  };
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    formMsg('Salvando…');
    try {
      const r = await postJson('/api/devices', deviceFormData());
      $('#device-dialog').close();
      await loadDevices();
      if (r.pushUrl) openPushDialog(r.id);
    } catch (err) {
      formMsg(err.message, 'error');
    }
  });
}

function setDeviceFilter(id) {
  state.deviceId = id;
  state.offset = 0;
  const box = $('#device-filter');
  const d = state.devices.find((x) => x.id === id);
  box.classList.toggle('hidden', !d);
  if (d) {
    box.innerHTML = `Filtrando por <b>${esc(deviceLabel(d))}</b> <button class="secondary">Limpar</button>`;
    box.querySelector('button').onclick = () => setDeviceFilter(null);
  }
  loadDevices();
  loadEvents();
}

async function loadStats() {
  const rows = await api('/api/stats?hours=24');
  const count = Object.fromEntries(rows.map((r) => [r.category, r.n]));
  const total = rows.reduce((a, r) => a + r.n, 0);
  const cards = [
    { key: '', label: 'Eventos nas últimas 24h', n: total, sev: 'low' },
    { key: 'motion', label: 'Movimento', n: count.motion || 0, sev: 'low' },
    { key: 'intrusion', label: 'Intrusão / linha', n: count.intrusion || 0, sev: 'medium' },
    { key: 'disconnect', label: state.categories.disconnect.label, n: count.disconnect || 0, sev: state.categories.disconnect.severity },
  ];
  $('#stats').replaceChildren(
    ...cards.map((c) => {
      const div = document.createElement('div');
      div.className = `stat ${c.sev}`;
      div.innerHTML = `<b>${c.n}</b><small>${esc(c.label)}</small>`;
      div.onclick = () => {
        $('#f-category').value = c.key;
        document.querySelectorAll('.stat').forEach((el) => el.classList.remove('active'));
        div.classList.add('active');
        state.offset = 0;
        loadEvents();
      };
      return div;
    })
  );
}

function matchesFilters(e) {
  const p = filterParams();
  if (p.get('category') && p.get('category') !== e.category) return false;
  if (p.get('severity') && p.get('severity') !== e.severity) return false;
  if (p.get('deviceId') && Number(p.get('deviceId')) !== e.device_id) return false;
  if (p.get('to') || p.get('q')) return false;
  return state.offset === 0;
}

function notify(e) {
  if (e.severity !== 'critical' || !('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(`${state.categories[e.category]?.label}: ${e.event_type}`, {
    body: `${e.device_alias || e.device_name || e.sender_ip}${e.channel ? ` · canal ${e.channel}` : ''}`,
    icon: e.snapshots?.[0]?.url,
  });
  n.onclick = () => { window.focus(); openViewer(e); };
}

function connectStream() {
  const es = new EventSource(withEmpresa('/api/stream'));
  const live = $('#live');
  es.onopen = () => setLive(true, 'ao vivo');
  es.onerror = () => setLive(false, 'reconectando…');
  es.addEventListener('hik-event', (msg) => {
    const e = JSON.parse(msg.data);
    if (matchesFilters(e)) {
      const box = $('#events');
      box.querySelector('.empty')?.remove();
      const current = box.querySelector(`[data-id="${e.id}"]`);
      if (current) current.replaceWith(eventCard(e, true));
      else box.prepend(eventCard(e, true));
      while (box.children.length > PAGE_SIZE) box.lastElementChild.remove();
      paintIcons();
    }
    if (!e.grouped) notify(e);
    loadDevices();
    loadStats();
  });
  let pending;
  let moniReload;
  es.addEventListener('hikconnect', (msg) => {
    if ($('#hc-dialog').open) renderHikConnect(JSON.parse(msg.data));
  });
  es.addEventListener('moni', (msg) => {
    if ($('#moni-dialog').open) api('/api/moni').then(renderMoni);
    clearTimeout(moniReload);
    moniReload = setTimeout(loadEvents, 1000);
  });
  es.addEventListener('iprp', (msg) => {
    if ($('#dc09-dialog').open) renderIprp(JSON.parse(msg.data));
  });
  es.addEventListener('dc09', () => {
    if ($('#dc09-dialog').open) api('/api/dc09').then(renderDc09);
  });
  es.addEventListener('device', () => {
    clearTimeout(pending);
    pending = setTimeout(loadDevices, 300);
  });
}

function tenantMsg(text, kind = '') {
  $('#tenant-msg').textContent = text;
  $('#tenant-msg').className = `form-msg ${kind}`;
}
function userMsg(text, kind = '') {
  $('#user-msg').textContent = text;
  $('#user-msg').className = `form-msg ${kind}`;
}

function fillTenantForm(tenant) {
  const form = $('#tenant-form');
  form.id.value = tenant?.id || '';
  form.name.value = tenant?.name || '';
  form.moniUrl.value = tenant?.moniUrl || '';
  form.moniUsername.value = tenant?.moniUsername || '';
  form.moniPassword.value = '';
  form.moniPassword.placeholder = tenant?.hasPassword ? 'deixe em branco para manter' : '';
  form.moniEmpresa.value = tenant?.moniEmpresa || '';
  form.moniConjunto.value = tenant?.moniConjunto || '';
  form.moniPhotoBase.value = tenant?.moniPhotoBase || '';
  form.moniEnabled.checked = Boolean(tenant?.moniEnabled);
  $('#tenant-form-title').textContent = tenant ? tenant.name : 'Nova empresa';
  $('#tenant-open').hidden = !tenant;
  tenantMsg('');
}

function renderTenants() {
  const box = $('#tenant-list');
  box.replaceChildren(...state.tenants.map((tenant) => {
    const item = document.createElement('div');
    item.className = `tenant-item${Number($('#tenant-form').id.value) === tenant.id ? ' active' : ''}`;
    item.innerHTML = `<div><b>${esc(tenant.name)}</b><div class="meta">${tenant.devices} equipamento(s) · ${tenant.users} usuário(s)${tenant.moniEnabled ? ' · Moni ativo' : ''}</div></div>`;
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Abrir';
    open.onclick = (ev) => { ev.stopPropagation(); openCompany(tenant); };
    item.append(open);
    item.onclick = () => { fillTenantForm(tenant); renderTenants(); };
    return item;
  }));
  const sel = $('#user-tenant');
  const current = sel.value;
  sel.replaceChildren(...state.tenants.map((tenant) => new Option(tenant.name, String(tenant.id))));
  if (current) sel.value = current;
}

function renderUsers() {
  const box = $('#user-list');
  const users = state.users.filter((user) => user.role !== 'superadmin');
  if (!users.length) {
    box.innerHTML = '<p class="hint">Nenhum usuário de empresa ainda.</p>';
    return;
  }
  box.replaceChildren(...users.map((user) => {
    const item = document.createElement('div');
    item.className = 'tenant-item';
    item.innerHTML = `<div><b>${esc(user.username)}</b><div class="meta">${esc(user.tenant_name || 'Sem empresa')}</div></div>`;
    const actions = document.createElement('div');
    actions.className = 'row';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'secondary';
    edit.textContent = 'Editar';
    edit.onclick = () => {
      const form = $('#user-form');
      form.id.value = user.id;
      form.username.value = user.username;
      form.password.value = '';
      form.tenantId.value = String(user.tenant_id || '');
      $('#user-cancel').hidden = false;
      userMsg('');
    };
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remover';
    remove.onclick = async () => {
      if (!confirm(`Remover o usuário ${user.username}?`)) return;
      try {
        await api(`/api/users/${user.id}`, { method: 'DELETE' });
        await loadTenantAdmin();
      } catch (err) {
        userMsg(err.message, 'error');
      }
    };
    actions.append(edit, remove);
    item.append(actions);
    return item;
  }));
}

async function loadTenantAdmin() {
  state.tenants = await api('/api/tenants');
  state.users = await api('/api/users');
  renderTenants();
  renderUsers();
}

function openCompany(tenant) {
  sessionStorage.setItem('monitsec.empresa', String(tenant.id));
  location.reload();
}

function setupTenantAdmin() {
  $('#tenant-new').onclick = () => { fillTenantForm(null); renderTenants(); };
  $('#tenant-open').onclick = () => {
    const tenant = state.tenants.find((row) => row.id === Number($('#tenant-form').id.value));
    if (tenant) openCompany(tenant);
  };
  $('#tenant-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const body = {
      name: form.name.value.trim(),
      moniUrl: form.moniUrl.value.trim(),
      moniUsername: form.moniUsername.value.trim(),
      moniPassword: form.moniPassword.value || undefined,
      moniEmpresa: form.moniEmpresa.value,
      moniConjunto: form.moniConjunto.value,
      moniPhotoBase: form.moniPhotoBase.value.trim(),
      moniEnabled: form.moniEnabled.checked,
    };
    tenantMsg(body.moniEnabled ? 'Testando o Moni e salvando…' : 'Salvando…');
    try {
      const saved = form.id.value
        ? await api(`/api/tenants/${form.id.value}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        : await postJson('/api/tenants', body);
      await loadTenantAdmin();
      fillTenantForm(state.tenants.find((row) => row.id === saved.id) || saved);
      tenantMsg('Empresa salva.', 'ok');
    } catch (err) {
      tenantMsg(err.message, 'error');
    }
  });
  $('#user-cancel').onclick = () => {
    $('#user-form').reset();
    $('#user-form').id.value = '';
    $('#user-cancel').hidden = true;
    userMsg('');
  };
  $('#user-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const body = { username: form.username.value.trim(), password: form.password.value, tenantId: Number(form.tenantId.value) };
    userMsg('Salvando…');
    try {
      if (form.id.value) {
        if (!body.password) delete body.password;
        await api(`/api/users/${form.id.value}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } else {
        await postJson('/api/users', body);
      }
      form.reset();
      form.id.value = '';
      $('#user-cancel').hidden = true;
      await loadTenantAdmin();
      userMsg('Usuário salvo.', 'ok');
    } catch (err) {
      userMsg(err.message, 'error');
    }
  });
  $('#tenants-logout').onclick = async () => {
    await fetch('/api/logout', { method: 'POST' });
    location.replace('/login');
  };
  $('#tenants-back').onclick = () => {
    sessionStorage.removeItem('monitsec.empresa');
    location.reload();
  };
}

async function showTenants() {
  document.querySelector('.shell').classList.add('hidden');
  $('#tenants-page').classList.remove('hidden');
  setupTenantAdmin();
  await loadTenantAdmin();
  const bletec = state.tenants.find((row) => row.name === 'Bletec') || state.tenants[0];
  if (bletec) fillTenantForm(bletec);
  paintIcons();
}

async function init() {
  const session = await api('/api/session');
  state.role = session.role;
  if (session.role === 'superadmin') {
    const saved = Number(sessionStorage.getItem('monitsec.empresa') || 0);
    if (!saved) {
      await showTenants();
      return;
    }
    const tenants = await api('/api/tenants');
    const tenant = tenants.find((row) => row.id === saved);
    if (!tenant) {
      sessionStorage.removeItem('monitsec.empresa');
      await showTenants();
      return;
    }
    state.tenantId = tenant.id;
    state.tenantName = tenant.name;
    $('#tenants-back').classList.remove('hidden');
  } else {
    state.tenantId = session.tenantId;
    state.tenantName = session.tenantName || '';
  }
  if (state.tenantName) $('#tenant-label').textContent = `${state.tenantName} · Central de eventos`;
  $('#tenants-back').onclick = () => {
    sessionStorage.removeItem('monitsec.empresa');
    location.reload();
  };
  state.categories = await api('/api/categories');
  const sel = $('#f-category');
  for (const [k, v] of Object.entries(state.categories)) sel.add(new Option(v.label, k));

  setupDeviceForm();
  setupCloudDialog();
  setupDc09Dialog();
  setupHikConnectDialog();
  setupMoniDialog();
  setupMoniLink();
  setupConfigDialog();
  document.querySelectorAll('.rail-pop button').forEach((btn) => {
    btn.addEventListener('click', () => { btn.closest('details').open = false; });
  });
  $('#device-search').addEventListener('input', renderDevices);
  $('#device-unlinked').addEventListener('change', renderDevices);
  const dateOpts = { enableTime: true, time_24hr: true, locale: window.flatpickr?.l10ns?.pt, dateFormat: 'Y-m-d\\TH:i', altInput: true, altFormat: 'd/m/Y H:i', allowInput: true, minuteIncrement: 1 };
  window.flatpickr?.('#filters [name="from"]', dateOpts);
  window.flatpickr?.('#filters [name="to"]', dateOpts);
  $('#filters').addEventListener('submit', (ev) => { ev.preventDefault(); state.offset = 0; loadEvents(); });
  $('#prev').onclick = () => { state.offset = Math.max(0, state.offset - PAGE_SIZE); loadEvents(); };
  $('#next').onclick = () => { state.offset += PAGE_SIZE; loadEvents(); };
  $('#ack-all').onclick = async () => {
    if (!confirm('Marcar como reconhecidos todos os eventos pendentes do filtro atual?')) return;
    const p = Object.fromEntries(filterParams());
    await api('/api/events/ack-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    loadEvents();
    loadDevices();
  };
  $('#logout').onclick = async () => {
    await fetch('/api/logout', { method: 'POST' });
    location.replace('/login');
  };
  if ('Notification' in window && Notification.permission === 'default') {
    document.body.addEventListener('click', () => Notification.requestPermission(), { once: true });
  }

  paintIcons();
  await Promise.all([loadStats(), loadDevices(), loadEvents()]);
  connectStream();
}

init();
