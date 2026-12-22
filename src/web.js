import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { CATEGORIES } from './parser.js';
import { IsapiAuthError } from './isapi.js';
import { clientFor, enableCenterNotifications } from './monitor.js';
import { configureHttpHost } from './push.js';
import { createAuth } from './auth.js';

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
  }
  return 'localhost';
}

export function startWeb(cfg, { db, bus, monitor, cloud, dc09, iprp, hikconnect, moni, pushCfg, snapshotsDir, publicDir }, log = console) {
  const app = express();
  // Comando do operador no Moni (armar, desarmar, status). A autenticação é a Digest do grupo, não a do painel.
  app.use((req, res, next) => {
    if (!req.url.startsWith('/ISAPI')) return next();
    log.info(`[moni] conexão ${req.method} ${req.url.slice(0, 180)} de ${req.socket?.remoteAddress || ''}`);
    const chunks = [];
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      moni.handleGateway(req, res, Buffer.concat(chunks).toString('utf8')).catch((err) => {
        log.warn(`[moni] comando não atendido: ${err.message}`);
        if (!res.headersSent) res.status(500).json({ statusCode: 3, statusString: 'Device Error', errorMsg: 'deviceError' });
      });
    };
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', finish);
    req.on('error', finish);
    if (req.headers['content-length'] == null) setTimeout(finish, 150);
  });
  app.use(express.json());

  // Foto do evento pelo link enviado ao Moni; a assinatura dispensa o login do painel.
  app.get(['/f/:token', '/images/:token'], (req, res) => {
    const token = req.params.token.toLowerCase();
    const indexed = /^painted_(\d+)_(\d+)_([0-9a-f]{10})(?:\.jpg)?$/.exec(token);
    const plain = indexed ? null : /(\d+)[._]([0-9a-f]{10})(?:\.jpg)?$/.exec(token);
    const id = indexed?.[1] || plain?.[1];
    const index = indexed ? Number(indexed[2]) : 1;
    const sig = indexed?.[3] || plain?.[2];
    const files = id && sig === moni.photoSig(id) ? db.snapshotFiles(id) : [];
    const file = files[Math.max(0, index - 1)]?.file_path ?? null;
    if (!file) {
      log.warn(`[moni] link de foto inválido pedido por ${req.ip}: ${req.originalUrl}`);
      return res.status(404).send('Foto não encontrada');
    }
    res.sendFile(path.join(snapshotsDir, file), (err) => {
      if (err) log.warn(`[moni] falha ao entregar a foto do evento #${id} a ${req.ip}: ${err.message}`);
    });
  });

  const auth = createAuth(db);
  app.get('/login', (req, res) => {
    if (auth.user(req)) return res.redirect('/');
    res.sendFile(path.join(publicDir, 'login.html'));
  });
  app.get(['/login.css', '/login.js'], (req, res) => {
    res.sendFile(path.join(publicDir, req.path.slice(1)));
  });
  app.use('/vendor', express.static(path.join(publicDir, 'vendor'), { maxAge: '7d', fallthrough: false }));
  app.get('/api/session', (req, res) => {
    const session = auth.session(req);
    if (!session) return res.status(401).json({ error: 'Faça login para continuar' });
    const tenant = session.tenantId ? db.getTenant(session.tenantId) : null;
    res.json({ user: session.user, role: session.role, tenantId: session.tenantId || null, tenantName: tenant?.name || null });
  });
  app.post('/api/login', (req, res) => {
    const result = auth.login(req, res);
    if (!result.ok) return res.status(401).json({ error: result.error });
    res.json({ user: result.user, role: result.role, tenantId: result.tenantId });
  });
  app.post('/api/logout', (req, res) => {
    auth.logout(req, res);
    res.json({ ok: true });
  });
  app.use(auth.require);

  const asyncRoute = (fn) => (req, res) =>
    fn(req, res).catch((err) => {
      const msg = err instanceof IsapiAuthError ? err.message : err.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || err.name === 'TimeoutError'
        ? 'Tempo esgotado ao conectar no equipamento' : err.cause?.code ? `Falha de conexão (${err.cause.code})` : err.message;
      res.status(400).json({ error: msg });
    });

  const tenantOf = (req) => {
    const session = auth.session(req);
    if (!session) return null;
    if (session.role !== 'superadmin') return session.tenantId || null;
    const id = Number(req.query.empresa || req.get('x-tenant') || 0);
    return id || null;
  };
  const scopedTenant = (req, res) => {
    const id = tenantOf(req);
    if (!id || !db.getTenant(id)) {
      res.status(400).json({ error: 'Escolha a empresa' });
      return null;
    }
    return id;
  };
  const deviceInScope = (req, device) => {
    const id = tenantOf(req);
    return Boolean(device && id && Number(device.tenant_id) === Number(id));
  };
  const publicTenant = (row) => row && ({
    id: row.id,
    name: row.name,
    moniUrl: row.moni_url || '',
    moniUsername: row.moni_username || '',
    moniEmpresa: row.moni_empresa || '',
    moniConjunto: row.moni_conjunto || '',
    moniEnabled: Boolean(row.moni_enabled),
    moniPhotoBase: row.moni_photo_base || '',
    hasPassword: Boolean(row.has_password ?? row.moni_password),
    devices: row.devices ?? 0,
    users: row.users ?? 0,
  });

  app.get('/api/tenants', auth.requireSuper, (_req, res) => {
    res.json(db.listTenants().map(publicTenant));
  });
  app.post('/api/tenants', auth.requireSuper, asyncRoute(async (req, res) => {
    const body = req.body || {};
    if (body.moniEnabled && body.moniUrl) await moni.test({ url: body.moniUrl, username: body.moniUsername, password: body.moniPassword });
    const saved = db.saveTenant({
      name: body.name,
      moniUrl: body.moniUrl,
      moniUsername: body.moniUsername,
      moniPassword: body.moniPassword,
      moniEmpresa: body.moniEmpresa,
      moniConjunto: body.moniConjunto,
      moniEnabled: Boolean(body.moniEnabled),
      moniPhotoBase: body.moniPhotoBase,
    });
    moni.syncConnections?.();
    res.json(publicTenant(db.listTenants().find((row) => row.id === saved.id)));
  }));
  app.put('/api/tenants/:id', auth.requireSuper, asyncRoute(async (req, res) => {
    const body = req.body || {};
    const current = db.getTenant(req.params.id);
    if (!current) return res.status(404).json({ error: 'Empresa não encontrada' });
    if (body.moniEnabled && (body.moniUrl || current.moni_url)) {
      await moni.test({
        url: body.moniUrl || current.moni_url,
        username: body.moniUsername ?? current.moni_username,
        password: body.moniPassword || current.moni_password,
      });
    }
    db.saveTenant({
      id: current.id,
      name: body.name || current.name,
      moniUrl: body.moniUrl,
      moniUsername: body.moniUsername,
      moniPassword: body.moniPassword,
      moniEmpresa: body.moniEmpresa,
      moniConjunto: body.moniConjunto,
      moniEnabled: body.moniEnabled,
      moniPhotoBase: body.moniPhotoBase,
    });
    await moni.configure({
      enabled: body.moniEnabled == null ? Boolean(current.moni_enabled) : Boolean(body.moniEnabled),
      url: body.moniUrl ?? current.moni_url,
      username: body.moniUsername ?? current.moni_username,
      password: body.moniPassword || undefined,
      empresa: body.moniEmpresa ?? current.moni_empresa,
      conjunto: body.moniConjunto ?? current.moni_conjunto,
      photoBase: body.moniPhotoBase ?? current.moni_photo_base,
    }, current.id);
    moni.syncConnections?.();
    res.json(publicTenant(db.listTenants().find((row) => row.id === current.id)));
  }));
  app.get('/api/users', auth.requireSuper, (_req, res) => res.json(db.listUsers()));
  app.post('/api/users', auth.requireSuper, (req, res) => {
    try {
      const body = req.body || {};
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres' });
      if (db.getUserByName(username)) return res.status(400).json({ error: 'Esse usuário já existe' });
      const tenantId = Number(body.tenantId);
      if (!db.getTenant(tenantId)) return res.status(400).json({ error: 'Escolha a empresa do usuário' });
      const secret = auth.hashPassword(password);
      res.json(db.saveUser({ username, ...secret, role: 'user', tenantId }));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.put('/api/users/:id', auth.requireSuper, (req, res) => {
    try {
      const body = req.body || {};
      const current = db.listUsers().find((row) => row.id === Number(req.params.id));
      if (!current) return res.status(404).json({ error: 'Usuário não encontrado' });
      if (current.role === 'superadmin') return res.status(400).json({ error: 'O superadmin não é alterado por aqui' });
      const tenantId = body.tenantId == null ? current.tenant_id : Number(body.tenantId);
      if (!db.getTenant(tenantId)) return res.status(400).json({ error: 'Escolha a empresa do usuário' });
      const secret = body.password ? auth.hashPassword(String(body.password)) : {};
      if (body.password && String(body.password).length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres' });
      res.json(db.saveUser({ id: current.id, username: body.username || current.username, ...secret, role: 'user', tenantId }));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.delete('/api/users/:id', auth.requireSuper, (req, res) => {
    try {
      res.json({ ok: db.deleteUser(req.params.id) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.use('/snapshots', express.static(snapshotsDir, { maxAge: '7d', fallthrough: false }));
  app.use(express.static(publicDir));

  app.get('/api/categories', (_req, res) => res.json(CATEGORIES));

  app.get('/api/events', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json(db.listEvents({ ...req.query, tenantId, unacked: req.query.unacked === '1' }));
  });

  app.get('/api/events/:id', (req, res) => {
    const event = db.getEvent(Number(req.params.id));
    const device = event?.device_id ? db.getDevice(event.device_id) : null;
    if (!event || !deviceInScope(req, device)) return res.status(404).json({ error: 'Evento não encontrado' });
    res.json(event);
  });

  app.post('/api/events/:id/ack', (req, res) => {
    const event = db.getEvent(Number(req.params.id));
    const device = event?.device_id ? db.getDevice(event.device_id) : null;
    if (!event || !deviceInScope(req, device)) return res.status(404).json({ error: 'Evento não encontrado' });
    res.json({ ok: db.acknowledge(req.params.id) });
  });

  app.post('/api/events/ack-all', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json({ count: db.acknowledgeAll({ ...(req.body || {}), tenantId }) });
  });

  app.get('/api/devices', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json(db.listDevices(tenantId));
  });

  app.patch('/api/devices/:id', (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    res.json({ ok: db.setDeviceAlias(req.params.id, req.body?.alias) });
  });

  const deviceInput = (body, existing) => ({
    alias: body.alias?.trim() || null,
    host: String(body.host || existing?.host || '').trim(),
    port: Number(body.port || existing?.port || 80),
    username: String(body.username || existing?.username || 'admin').trim(),
    password: body.password || existing?.password || '',
  });

  // Testa a conexão sem salvar.
  app.post('/api/devices/test', asyncRoute(async (req, res) => {
    const input = deviceInput(req.body || {}, req.body?.id && db.getDevice(req.body.id));
    if (!input.host) return res.status(400).json({ error: 'Informe o IP ou host' });
    res.json(await clientFor(input).deviceInfo());
  }));

  const pushBaseUrl = () => pushCfg.publicUrl || `http://${lanIp()}:${pushCfg.port}`;
  const pushUrlFor = (device, base = pushBaseUrl()) => `${base.replace(/\/+$/, '')}/hik/${device.push_token}`;

  app.get('/api/config', (_req, res) => {
    res.json({ pushBaseUrl: pushBaseUrl(), publicConfigured: Boolean(pushCfg.publicUrl), pushPort: pushCfg.port });
  });

  // Cadastra (ou edita, com body.id) um equipamento: monitorado via ISAPI ou, com mode=push, recebendo pelo envio do DVR.
  app.post('/api/devices', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const existing = req.body?.id ? db.getDevice(req.body.id) : null;
    if (existing && !deviceInScope(req, existing)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    if (req.body?.mode === 'push') {
      const b = req.body;
      const id = db.savePushDevice({
        id: existing?.id, alias: b.alias?.trim(), host: b.host?.trim(), port: Number(b.port) || null,
        username: b.username?.trim(), password: b.password || null,
      });
      monitor.stop(id);
      const device = db.getDevice(id);
      db.setDeviceTenant(id, tenantId);
      if (device.host && device.password) {
        // Opcional: se o DVR estiver acessível agora, aproveita para ler modelo e número de série.
        clientFor(device).deviceInfo().then((info) => db.updateDeviceInfo(id, info)).catch(() => {});
      }
      return res.json({ id, pushUrl: pushUrlFor(device) });
    }
    const input = deviceInput(req.body || {}, existing);
    if (!input.host) return res.status(400).json({ error: 'Informe o IP ou host' });
    if (!input.password) return res.status(400).json({ error: 'Informe a senha' });
    const info = await clientFor(input).deviceInfo();
    const id = db.saveMonitoredDevice({ ...input, id: existing?.id, info });
    db.setDeviceTenant(id, tenantId);
    monitor.reload(id);
    res.json({ id, info });
  }));

  app.delete('/api/devices/:id', (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    monitor.stop(Number(req.params.id));
    res.json({ ok: db.deleteDevice(req.params.id) });
  });

  // Liga "notificar centro" nos gatilhos do DVR para os eventos saírem no fluxo de alertas.
  app.post('/api/devices/:id/setup-notifications', asyncRoute(async (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    if (!device?.cloud_serial && (!device?.host || !device.password)) return res.status(400).json({ error: 'Cadastre IP, usuário e senha do equipamento para configurá-lo remotamente' });
    const client = clientFor(device);
    const known = device.channels ? Object.keys(JSON.parse(device.channels)) : [];
    const channels = known.length ? known : Array.from({ length: Number(req.body?.channels) || 16 }, (_, i) => String(i + 1));
    const result = await enableCenterNotifications(client, { channels, includeMotion: Boolean(req.body?.includeMotion), log });
    log.info(`[isapi] gatilhos de ${device.alias || device.name}: ${result.updated.length} ativado(s), ${result.already.length} já ativo(s)`);
    res.json(result);
  }));

  // Hik-Partner Pro
  app.get('/api/hikconnect', (_req, res) => res.json(hikconnect.status()));

  app.post('/api/hikconnect', asyncRoute(async (req, res) => {
    res.json(await hikconnect.configure(req.body || {}));
  }));

  app.get('/api/hikconnect/devices', asyncRoute(async (req, res) => {
    res.json(await hikconnect.devices(String(req.query.account || '')));
  }));

  app.post('/api/hikconnect/devices', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const before = new Set(db.listDevices().map((d) => d.id));
    const result = await hikconnect.addDevices(String(req.body?.account || ''), req.body?.serials);
    for (const device of db.listDevices()) if (!before.has(device.id)) db.setDeviceTenant(device.id, tenantId);
    res.json(result);
  }));

  app.post('/api/hikconnect/membership', asyncRoute(async (_req, res) => {
    res.json({ accounts: await hikconnect.membership() });
  }));

  app.post('/api/hikconnect/sync', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const account = String(req.body?.account || '').trim();
    const before = new Set(db.listDevices().map((d) => d.id));
    const result = account ? await hikconnect.sync(account) : { accounts: await hikconnect.syncAll() };
    for (const device of db.listDevices()) if (!before.has(device.id)) db.setDeviceTenant(device.id, tenantId);
    res.json(result);
  }));

  app.get('/api/moni', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json({ ...moni.status(tenantId), suggestedPhotoBase: `http://${lanIp()}:${cfg.port}` });
  });

  app.post('/api/moni', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json(await moni.configure(req.body || {}, tenantId));
  }));

  app.post('/api/moni/test', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.json(await moni.test(req.body || {}, tenantId));
  }));

  app.put('/api/devices/:id/moni', (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    const b = req.body || {};
    const ok = db.setDeviceMoni(req.params.id, {
      cliente: String(b.cliente || '').trim(), particao: String(b.particao || '').trim(),
      empresa: String(b.empresa ?? '').trim(), conjunto: String(b.conjunto ?? '').trim(),
      setores: b.setores && typeof b.setores === 'object' ? b.setores : {},
    });
    moni.syncConnections?.();
    res.json({ ok });
  });

  app.get('/api/devices/:id/channels', asyncRoute(async (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device)) return res.status(404).json({ error: 'Equipamento não encontrado' });
    const byChannel = new Map();
    const add = (channel, name) => {
      const n = Number(String(channel).replace(/\D/g, ''));
      if (!n) return;
      const current = byChannel.get(n);
      if (!current || (!current.name && name)) byChannel.set(n, { channel: n, name: name || current?.name || '' });
    };
    if (device?.channels) {
      try {
        for (const [id, info] of Object.entries(JSON.parse(device.channels))) add(id, info?.name);
      } catch {}
    }
    for (const channel of db.eventChannels(req.params.id)) add(channel, '');
    if (device?.serial) for (const cam of await hikconnect.cameras(device.serial)) add(cam.channel, cam.name);
    res.json([...byChannel.values()].sort((a, b) => a.channel - b.channel));
  }));

  app.post('/api/events/:id/moni', asyncRoute(async (req, res) => {
    const event = db.getEvent(Number(req.params.id));
    const device = event?.device_id ? db.getDevice(event.device_id) : null;
    if (!event || !deviceInScope(req, device)) return res.status(404).json({ error: 'Evento não encontrado' });
    res.json(await moni.resend(Number(req.params.id)));
  }));

  app.get('/api/iprp', (_req, res) => res.json(iprp.status()));

  app.post('/api/iprp', asyncRoute(async (req, res) => {
    res.json(await iprp.configure(req.body || {}));
  }));

  app.get('/api/dc09', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const accounts = db.listDevices(tenantId).filter((d) => d.arc_account);
    res.json({ ...dc09.status(), localIp: lanIp(), accounts });
  });

  app.post('/api/dc09', asyncRoute(async (req, res) => {
    res.json({ ...(await dc09.configure(req.body || {})), localIp: lanIp() });
  }));

  app.get('/api/cloud/status', (_req, res) => res.json(cloud.status()));

  app.post('/api/cloud/test', asyncRoute(async (_req, res) => {
    if (!cloud.hpp.configured) return res.status(400).json({ error: 'Cadastre a AppKey e a SecretKey do Hik-Partner Pro' });
    res.json(await cloud.test());
  }));

  app.get('/api/cloud/settings', (_req, res) => res.json(cloud.settings()));

  app.post('/api/cloud/settings', asyncRoute(async (req, res) => {
    res.json(await cloud.configure(req.body || {}));
  }));

  app.get('/api/cloud/devices', asyncRoute(async (_req, res) => {
    if (!cloud.hpp.configured) return res.status(400).json({ error: 'Cadastre a AppKey e a SecretKey do Hik-Partner Pro' });
    const list = await cloud.hpp.listDevices();
    res.json(list.map(({ raw, ...d }) => ({ ...d, imported: Boolean(d.serial && db.findByCloudSerial(d.serial)) })));
  }));

  app.post('/api/cloud/import', asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const devices = Array.isArray(req.body?.devices) ? req.body.devices : [];
    const ids = [];
    for (const d of devices) {
      if (!d.serial) continue;
      const id = db.saveCloudDevice({ serial: String(d.serial), name: d.name, model: d.model, alias: d.alias });
      db.setDeviceTenant(id, tenantId);
      monitor.reload(id);
      ids.push(id);
    }
    log.info(`[hpp] ${ids.length} equipamento(s) importado(s) do Hik-Partner Pro`);
    res.json({ imported: ids.length });
  }));

  app.get('/api/devices/:id/push-url', (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device) || !device?.push_token) return res.status(404).json({ error: 'Equipamento não está no modo de envio' });
    res.json({ pushUrl: pushUrlFor(device) });
  });

  // Grava no DVR o endereço do receptor (requer acesso ao DVR neste momento, ex.: rede local ou acesso remoto pontual).
  app.post('/api/devices/:id/push-setup', asyncRoute(async (req, res) => {
    const device = db.getDevice(req.params.id);
    if (!deviceInScope(req, device) || !device?.push_token) return res.status(404).json({ error: 'Equipamento não está no modo de envio' });
    if (!device.host || !device.password) return res.status(400).json({ error: 'Cadastre IP, usuário e senha para configurar o DVR automaticamente' });
    const url = pushUrlFor(device, req.body?.baseUrl || undefined);
    const applied = await configureHttpHost(clientFor(device), url);
    log.info(`[push] ${device.alias || device.name}: DVR configurado para enviar a ${url}`);
    res.json({ url, applied });
  }));

  app.get('/api/stats', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const hours = Number(req.query.hours) || 24;
    res.json(db.stats(new Date(Date.now() - hours * 3600e3).toISOString(), tenantId));
  });

  // Server-Sent Events: o painel recebe cada evento novo assim que o DVR envia o e-mail.
  app.get('/api/stream', (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (event) => {
      if (Number(event.tenant_id) !== Number(tenantId)) return;
      res.write(`event: hik-event\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const sendDevice = (d) => {
      if (d?.id) {
        const device = db.getDevice(d.id);
        if (device && Number(device.tenant_id) !== Number(tenantId)) return;
      }
      res.write(`event: device\ndata: ${JSON.stringify(d)}\n\n`);
    };
    const sendDc09 = (s) => res.write(`event: dc09\ndata: ${JSON.stringify(s)}\n\n`);
    const sendIprp = (s) => res.write(`event: iprp\ndata: ${JSON.stringify(s)}\n\n`);
    const sendHc = (s) => res.write(`event: hikconnect\ndata: ${JSON.stringify(s)}\n\n`);
    const sendMoni = (s) => res.write(`event: moni\ndata: ${JSON.stringify(s)}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    bus.on('moni', sendMoni);
    bus.on('event', send);
    bus.on('device', sendDevice);
    bus.on('dc09', sendDc09);
    bus.on('iprp', sendIprp);
    bus.on('hikconnect', sendHc);
    req.on('close', () => {
      bus.off('moni', sendMoni);
      bus.off('iprp', sendIprp);
      bus.off('hikconnect', sendHc);
      clearInterval(ping);
      bus.off('event', send);
      bus.off('device', sendDevice);
      bus.off('dc09', sendDc09);
    });
  });

  app.get('*', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  app.listen(cfg.port, () => log.info(`[web] painel em http://localhost:${cfg.port}`));
  return app;
}
