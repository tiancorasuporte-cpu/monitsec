import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS devices (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device_key  TEXT NOT NULL UNIQUE,
      name        TEXT,
      serial      TEXT,
      ip          TEXT,
      mail_from   TEXT,
      alias       TEXT,
      last_seen   TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id     INTEGER REFERENCES devices(id) ON DELETE SET NULL,
      event_type    TEXT NOT NULL,
      category      TEXT NOT NULL,
      severity      TEXT NOT NULL,
      channel       TEXT,
      camera_name   TEXT,
      event_time    TEXT,
      event_time_raw TEXT,
      received_at   TEXT NOT NULL,
      subject       TEXT,
      body          TEXT,
      sender_ip     TEXT,
      acknowledged  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_category ON events(category);
    CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id);

    CREATE TABLE IF NOT EXISTS snapshots (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id   INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      file_path  TEXT NOT NULL,
      filename   TEXT,
      mime       TEXT,
      size       INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_event ON snapshots(event_id);
  `);

  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      moni_url TEXT,
      moni_username TEXT,
      moni_password TEXT,
      moni_empresa TEXT,
      moni_conjunto TEXT,
      moni_enabled INTEGER NOT NULL DEFAULT 0,
      moni_photo_base TEXT,
      moni_codes TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      role TEXT NOT NULL,
      tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Colunas para equipamentos monitorados diretamente pela ISAPI.
  const deviceCols = new Set(db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name));
  for (const [col, def] of [
    ['host', 'TEXT'],
    ['port', 'INTEGER'],
    ['username', 'TEXT'],
    ['password', 'TEXT'],
    ['model', 'TEXT'],
    ['firmware', 'TEXT'],
    ['monitor', 'INTEGER NOT NULL DEFAULT 0'],
    ['status', "TEXT NOT NULL DEFAULT 'unknown'"],
    ['status_detail', 'TEXT'],
    ['status_changed_at', 'TEXT'],
    ['channels', 'TEXT'],
    ['push_token', 'TEXT'],
    ['cloud_serial', 'TEXT'],
    ['arc_account', 'TEXT'],
    ['moni_cliente', 'TEXT'],
    ['moni_particao', 'TEXT'],
    ['moni_empresa', 'INTEGER'],
    ['moni_conjunto', 'INTEGER'],
    ['moni_setores', 'TEXT'],
    ['hc_account', 'TEXT'],
    ['tenant_id', 'INTEGER'],
  ]) {
    if (!deviceCols.has(col)) db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${def}`);
  }

  // Envio ao Moni: NULL = não se aplica; 'pending', 'sent' ou 'error'.
  const eventCols = new Set(db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
  for (const [col, def] of [
    ['moni_status', 'TEXT'],
    ['moni_error', 'TEXT'],
    ['moni_at', 'TEXT'],
    ['opened_at', 'TEXT'],
  ]) {
    if (!eventCols.has(col)) db.exec(`ALTER TABLE events ADD COLUMN ${col} ${def}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_moni ON events(moni_status) WHERE moni_status = 'pending'");

  const stmt = {
    findDevice: db.prepare('SELECT * FROM devices WHERE device_key = ?'),
    insertDevice: db.prepare(
      `INSERT INTO devices (device_key, name, serial, ip, mail_from, last_seen, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    touchDevice: db.prepare(
      `UPDATE devices SET name = COALESCE(?, name), serial = COALESCE(?, serial),
         ip = COALESCE(?, ip), mail_from = COALESCE(?, mail_from), last_seen = ? WHERE id = ?`
    ),
    insertEvent: db.prepare(
      `INSERT INTO events (device_id, event_type, category, severity, channel, camera_name,
         event_time, event_time_raw, received_at, subject, body, sender_ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    insertSnapshot: db.prepare(
      'INSERT INTO snapshots (event_id, file_path, filename, mime, size) VALUES (?, ?, ?, ?, ?)'
    ),
    snapshotsOf: db.prepare('SELECT id, file_path, filename, mime, size FROM snapshots WHERE event_id = ?'),
    ack: db.prepare('UPDATE events SET acknowledged = 1 WHERE id = ?'),
    setAlias: db.prepare('UPDATE devices SET alias = ? WHERE id = ?'),
  };

  const EVENT_SELECT = `
    SELECT e.*, d.name AS device_name, d.alias AS device_alias, d.serial AS device_serial, d.ip AS device_ip, d.tenant_id
    FROM events e LEFT JOIN devices d ON d.id = e.device_id`;

  const withSnapshots = (event) =>
    event && {
      ...event,
      snapshots: stmt.snapshotsOf.all(event.id).map((s) => ({
        ...s,
        url: `/snapshots/${s.file_path.replace(/\\/g, '/')}`,
      })),
    };

  const setting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
  if (!db.prepare('SELECT id FROM tenants LIMIT 1').get()) {
    const codes = setting('moni.codes') || '{}';
    const id = Number(
      db.prepare(
        `INSERT INTO tenants (name, moni_url, moni_username, moni_password, moni_empresa, moni_conjunto,
           moni_enabled, moni_photo_base, moni_codes, created_at)
         VALUES ('Bletec', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        setting('moni.url') || '',
        setting('moni.username') || '',
        setting('moni.password') || '',
        setting('moni.empresa') || '',
        setting('moni.conjunto') || '',
        setting('moni.enabled') === '1' ? 1 : 0,
        setting('moni.photoBase') || '',
        codes,
        new Date().toISOString()
      ).lastInsertRowid
    );
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('tenant.defaultId', String(id));
  }
  const home = db.prepare("SELECT value FROM settings WHERE key = 'tenant.defaultId'").get()?.value
    || db.prepare('SELECT id FROM tenants ORDER BY id LIMIT 1').get()?.id;
  if (home) db.prepare('UPDATE devices SET tenant_id = ? WHERE tenant_id IS NULL').run(Number(home));
  if (!db.prepare('SELECT id FROM users LIMIT 1').get()) {
    db.prepare(
      'INSERT INTO users (username, salt, hash, role, tenant_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)'
    ).run(setting('auth.user') || 'superadmin', setting('auth.salt') || '', setting('auth.hash') || '', 'superadmin', new Date().toISOString());
  }

  return {
    raw: db,

    getSetting(key) {
      return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
    },

    setSetting(key, value) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    },

    upsertDevice({ name, serial, ip, mailFrom }) {
      const key = serial || name || ip || mailFrom || 'desconhecido';
      const now = new Date().toISOString();
      const existing = stmt.findDevice.get(key);
      if (existing) {
        stmt.touchDevice.run(name, serial, ip, mailFrom, now, existing.id);
        return existing.id;
      }
      return Number(stmt.insertDevice.run(key, name, serial, ip, mailFrom, now, now).lastInsertRowid);
    },

    insertEvent(e) {
      const id = Number(
        stmt.insertEvent.run(
          e.deviceId, e.eventType, e.category, e.severity, e.channel, e.cameraName,
          e.eventTime, e.eventTimeRaw, e.receivedAt, e.subject, e.body, e.senderIp
        ).lastInsertRowid
      );
      db.prepare('UPDATE events SET opened_at = ? WHERE id = ?').run(e.receivedAt, id);
      return id;
    },

    // Eventos com foto ainda abertos, para juntar outra foto do mesmo setor.
    openPhotoEvents(sinceIso) {
      return db
        .prepare(
          `SELECT e.id, e.device_id, e.channel, e.category, e.severity, e.received_at, e.opened_at, e.acknowledged, e.moni_status,
                  d.moni_cliente, d.moni_particao, d.moni_empresa, d.moni_setores
           FROM events e JOIN devices d ON d.id = e.device_id
           WHERE e.acknowledged = 0 AND COALESCE(e.opened_at, e.received_at) >= ?
             AND EXISTS (SELECT 1 FROM snapshots s WHERE s.event_id = e.id)
           ORDER BY e.received_at DESC`
        )
        .all(sinceIso);
    },

    touchGroupedEvent(id, { receivedAt, eventTime, severity }) {
      db.prepare(
        `UPDATE events SET received_at = ?, event_time = COALESCE(?, event_time),
           severity = COALESCE(?, severity) WHERE id = ?`
      ).run(receivedAt, eventTime ?? null, severity ?? null, Number(id));
    },

    insertSnapshot(eventId, { filePath, filename, mime, size }) {
      stmt.insertSnapshot.run(eventId, filePath, filename, mime, size);
    },

    getEvent(id) {
      return withSnapshots(db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(id));
    },

    listEvents({ category, severity, deviceId, tenantId, from, to, q, unacked, limit = 50, offset = 0 } = {}) {
      const where = [];
      const params = [];
      if (category) {
        const list = String(category).split(',');
        where.push(`e.category IN (${list.map(() => '?').join(',')})`);
        params.push(...list);
      }
      if (severity) { where.push('e.severity = ?'); params.push(severity); }
      if (deviceId) { where.push('e.device_id = ?'); params.push(Number(deviceId)); }
      if (tenantId) { where.push('d.tenant_id = ?'); params.push(Number(tenantId)); }
      if (from) { where.push('e.received_at >= ?'); params.push(from); }
      if (to) { where.push('e.received_at <= ?'); params.push(to); }
      if (unacked) where.push('e.acknowledged = 0');
      if (q) {
        where.push('(e.event_type LIKE ? OR e.camera_name LIKE ? OR e.channel LIKE ? OR d.name LIKE ? OR d.alias LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like, like);
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) AS n FROM events e LEFT JOIN devices d ON d.id = e.device_id ${clause}`).get(...params).n;
      const rows = db
        .prepare(`${EVENT_SELECT} ${clause} ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?`)
        .all(...params, Math.min(Number(limit) || 50, 500), Number(offset) || 0);
      return { total, items: rows.map(withSnapshots) };
    },

    listDevices(tenantId) {
      const where = tenantId ? 'WHERE d.tenant_id = ?' : '';
      return db
        .prepare(
          `SELECT d.id, d.device_key, d.name, d.serial, d.ip, d.mail_from, d.alias, d.last_seen, d.created_at,
             d.host, d.port, d.username, d.model, d.firmware, d.monitor, d.status, d.status_detail,
             d.status_changed_at, d.channels, d.push_token, d.cloud_serial, d.arc_account,
             d.moni_cliente, d.moni_particao, d.moni_empresa, d.moni_conjunto, d.moni_setores, d.hc_account, d.tenant_id,
             (SELECT COUNT(*) FROM events e WHERE e.device_id = d.id) AS total_events,
             (SELECT COUNT(*) FROM events e WHERE e.device_id = d.id AND e.acknowledged = 0
                AND e.severity = 'critical') AS open_critical,
             (SELECT e.event_type FROM events e WHERE e.device_id = d.id ORDER BY e.id DESC LIMIT 1) AS last_event_type,
             (SELECT e.category FROM events e WHERE e.device_id = d.id ORDER BY e.id DESC LIMIT 1) AS last_category
           FROM devices d ${where} ORDER BY d.last_seen DESC`
        )
        .all(...(tenantId ? [Number(tenantId)] : []));
    },

    stats(sinceIso, tenantId) {
      if (!tenantId) {
        return db
          .prepare('SELECT category, COUNT(*) AS n FROM events WHERE received_at >= ? GROUP BY category')
          .all(sinceIso);
      }
      return db
        .prepare(
          `SELECT e.category, COUNT(*) AS n FROM events e JOIN devices d ON d.id = e.device_id
           WHERE e.received_at >= ? AND d.tenant_id = ? GROUP BY e.category`
        )
        .all(sinceIso, Number(tenantId));
    },

    acknowledge(id) {
      return stmt.ack.run(Number(id)).changes > 0;
    },

    acknowledgeAll(filter = {}) {
      const { items } = this.listEvents({ ...filter, unacked: true, limit: 500 });
      for (const e of items) stmt.ack.run(e.id);
      return items.length;
    },

    setDeviceAlias(id, alias) {
      return stmt.setAlias.run(alias || null, Number(id)).changes > 0;
    },

    getDevice(id) {
      return db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(id));
    },

    monitoredDevices() {
      return db.prepare('SELECT * FROM devices WHERE monitor = 1').all();
    },

    // Cadastra (ou atualiza, se o número de série já existir) um equipamento monitorado via ISAPI.
    saveMonitoredDevice({ id, alias, host, port, username, password, info }) {
      const now = new Date().toISOString();
      const key = info?.serial || `isapi:${host}:${port}`;
      const existing = id ? this.getDevice(id) : stmt.findDevice.get(key);
      if (existing) {
        db.prepare(
          `UPDATE devices SET alias = COALESCE(?, alias), host = ?, port = ?, username = ?,
             password = COALESCE(?, password), name = COALESCE(?, name), serial = COALESCE(?, serial),
             model = COALESCE(?, model), firmware = COALESCE(?, firmware), ip = ?, monitor = 1,
             cloud_serial = NULL, status = 'unknown', status_detail = NULL WHERE id = ?`
        ).run(alias || null, host, port, username, password || null, info?.name ?? null, info?.serial ?? null,
          info?.model ?? null, info?.firmware ?? null, host, existing.id);
        return existing.id;
      }
      const created = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, serial, ip, alias, host, port, username, password, model,
               firmware, monitor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .run(key, info?.name ?? null, info?.serial ?? null, host, alias || null, host, port, username, password,
            info?.model ?? null, info?.firmware ?? null, now).lastInsertRowid
      );
      this.claimDevice(created);
      return created;
    },

    // Equipamento que envia os eventos por HTTP (sem IP fixo). Desliga o monitoramento direto.
    savePushDevice({ id, alias, host, port, username, password }) {
      const existing = id ? this.getDevice(id) : null;
      const token = existing?.push_token || crypto.randomBytes(16).toString('hex');
      if (existing) {
        db.prepare(
          `UPDATE devices SET alias = COALESCE(?, alias), host = COALESCE(?, host), port = COALESCE(?, port),
             username = COALESCE(?, username), password = COALESCE(?, password), monitor = 0, cloud_serial = NULL,
             status = CASE WHEN push_token IS NULL THEN 'unknown' ELSE status END,
             status_detail = CASE WHEN push_token IS NULL THEN 'Aguardando o primeiro envio do DVR' ELSE status_detail END,
             push_token = ?
           WHERE id = ?`
        ).run(alias || null, host || null, port || null, username || null, password || null, token, existing.id);
        return existing.id;
      }
      const created = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, alias, host, port, username, password, push_token, monitor, created_at,
               status_detail) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'Aguardando o primeiro envio do DVR')`
          )
          .run(`push:${token}`, alias || null, host || null, port || null, username || null, password || null, token,
            new Date().toISOString()).lastInsertRowid
      );
      this.claimDevice(created);
      return created;
    },

    // Equipamento vindo do Hik-Partner Pro. Se o número de série já existir (ex.: cadastrado por IP), passa a usar a nuvem.
    saveCloudDevice({ serial, name, model, alias }) {
      const existing = stmt.findDevice.get(serial) || db.prepare('SELECT * FROM devices WHERE serial = ? OR cloud_serial = ?').get(serial, serial);
      if (existing) {
        db.prepare(
          `UPDATE devices SET cloud_serial = ?, monitor = 1, name = COALESCE(name, ?), model = COALESCE(model, ?),
             alias = COALESCE(?, alias), status = 'unknown', status_detail = 'Conectando pela nuvem' WHERE id = ?`
        ).run(serial, name ?? null, model ?? null, alias || null, existing.id);
        return existing.id;
      }
      const id = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, serial, model, alias, cloud_serial, monitor, created_at, status_detail)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'Conectando pela nuvem')`
          )
          .run(serial, name ?? null, serial, model ?? null, alias || null, serial, new Date().toISOString()).lastInsertRowid
      );
      this.claimDevice(id);
      return id;
    },

    // Equipamento identificado pela conta (account ID) recebida por SIA DC-09. Criado na primeira mensagem.
    deviceForArcAccount(account, label) {
      const existing = db.prepare('SELECT * FROM devices WHERE arc_account = ?').get(account);
      if (existing) {
        if (label && !existing.name) db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(label, existing.id);
        return existing;
      }
      const now = new Date().toISOString();
      const id = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, arc_account, created_at, last_seen, status_detail)
             VALUES (?, ?, ?, ?, ?, 'Recebe pelo IP Receiver Pro (SIA DC-09)')`
          )
          .run(`dc09:${account}`, label || `Conta ${account}`, account, now, now).lastInsertRowid
      );
      this.claimDevice(id);
      return this.getDevice(id);
    },

    // Equipamento de um alarme lido do Event Monitor do IP Receiver Pro. O serial curto (ex.: L58337260)
    // também aparece dentro do serial completo gravado pela conexão direta.
    findIprpDevice(serial, account) {
      if (serial) {
        const bySerial = db
          .prepare(`SELECT * FROM devices WHERE serial = ?1 OR cloud_serial = ?1 OR (length(?1) >= 8 AND instr(serial, ?1) > 0)
                    ORDER BY id LIMIT 1`)
          .get(serial);
        if (bySerial) return bySerial;
      }
      return account ? db.prepare('SELECT * FROM devices WHERE arc_account = ?').get(account) : undefined;
    },

    createHikConnectDevice({ serial, name, account }) {
      const now = new Date().toISOString();
      const id = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, serial, created_at, last_seen, status_detail, hc_account)
             VALUES (?, ?, ?, ?, ?, 'Recebe alarmes com foto pelo Hik-Connect', ?)`
          )
          .run(`hc:${serial}`, name || serial, serial, now, now, account || null).lastInsertRowid
      );
      this.claimDevice(id);
      return this.getDevice(id);
    },

    setDeviceHcAccount(id, account) {
      if (!account) return;
      db.prepare('UPDATE devices SET hc_account = ? WHERE id = ?').run(account, Number(id));
    },

    createHppAlarmDevice({ serial, name, model }) {
      const now = new Date().toISOString();
      const id = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, serial, model, created_at, last_seen, status_detail)
             VALUES (?, ?, ?, ?, ?, ?, 'Recebe alarmes pela fila do Hik-Partner Pro')`
          )
          .run(`hpp:${serial}`, name || serial, serial, model || null, now, now).lastInsertRowid
      );
      this.claimDevice(id);
      return this.getDevice(id);
    },

    createIprpDevice({ serial, name, account }) {
      const now = new Date().toISOString();
      const taken = account && db.prepare('SELECT 1 FROM devices WHERE arc_account = ?').get(account);
      const id = Number(
        db
          .prepare(
            `INSERT INTO devices (device_key, name, serial, arc_account, created_at, last_seen, status_detail)
             VALUES (?, ?, ?, ?, ?, ?, 'Recebe pelo IP Receiver Pro')`
          )
          .run(`iprp:${serial || account}`, name || `Conta ${account}`, serial || null, taken ? null : account || null, now, now)
          .lastInsertRowid
      );
      this.claimDevice(id);
      return this.getDevice(id);
    },

    findByCloudSerial(serial) {
      return db.prepare('SELECT * FROM devices WHERE cloud_serial = ?').get(serial);
    },

    findByPushToken(token) {
      return db.prepare('SELECT * FROM devices WHERE push_token = ?').get(token);
    },

    pushDevices() {
      return db.prepare('SELECT * FROM devices WHERE push_token IS NOT NULL').all();
    },

    updateDeviceInfo(id, { name, serial, model, firmware, ip }) {
      db.prepare(
        `UPDATE devices SET name = COALESCE(?, name), serial = COALESCE(?, serial), model = COALESCE(?, model),
           firmware = COALESCE(?, firmware), ip = COALESCE(?, ip) WHERE id = ?`
      ).run(name ?? null, serial ?? null, model ?? null, firmware ?? null, ip ?? null, id);
    },

    setDeviceStatus(id, status, detail = null) {
      db.prepare(
        `UPDATE devices SET status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE ? END,
           status = ?, status_detail = ? WHERE id = ?`
      ).run(status, new Date().toISOString(), status, detail, id);
    },

    setDeviceChannels(id, channels) {
      db.prepare('UPDATE devices SET channels = ? WHERE id = ?').run(JSON.stringify(channels), id);
    },

    touchDeviceSeen(id) {
      db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), id);
    },

    // Vínculo com o cliente do Moni; cliente vazio desfaz o vínculo.
    setDeviceMoni(id, { cliente, particao, empresa, conjunto, setores }) {
      const num = (v) => (v === '' || v == null ? null : Number(v));
      const values = [cliente || null, cliente ? particao || '01' : null, cliente ? num(empresa) : null, cliente ? num(conjunto) : null];
      let setoresSql = '';
      if (setores) {
        const map = {};
        for (const [canal, setor] of Object.entries(setores)) {
          const c = Number(canal);
          const s = Number(setor);
          if (c > 0 && Number.isFinite(s) && s !== c) map[String(c)] = s;
        }
        setoresSql = ', moni_setores = ?';
        values.push(Object.keys(map).length ? JSON.stringify(map) : null);
      }
      values.push(Number(id));
      return db.prepare(`UPDATE devices SET moni_cliente = ?, moni_particao = ?, moni_empresa = ?, moni_conjunto = ?${setoresSql} WHERE id = ?`).run(...values).changes > 0;
    },

    eventChannels(id) {
      return db.prepare('SELECT DISTINCT channel FROM events WHERE device_id = ? AND channel IS NOT NULL AND channel != \'\'').all(Number(id)).map((r) => r.channel);
    },

    pendingMoniEvents(limit) {
      return db.prepare("SELECT id FROM events WHERE moni_status = 'pending' ORDER BY id LIMIT ?").all(limit).map((r) => r.id);
    },

    countPendingMoni() {
      return db.prepare("SELECT COUNT(*) AS n FROM events WHERE moni_status = 'pending'").get().n;
    },

    setMoniStatus(id, status, error) {
      db.prepare('UPDATE events SET moni_status = ?, moni_error = ?, moni_at = ? WHERE id = ?').run(status, error, new Date().toISOString(), id);
    },

    // Caminho da primeira imagem do evento (link da foto enviado ao Moni).
    firstSnapshotPath(eventId) {
      return db.prepare('SELECT file_path FROM snapshots WHERE event_id = ? ORDER BY id LIMIT 1').get(Number(eventId))?.file_path ?? null;
    },

    snapshotFiles(eventId) {
      return db.prepare('SELECT id, file_path, filename, mime FROM snapshots WHERE event_id = ? ORDER BY id').all(Number(eventId));
    },

    deleteDevice(id) {
      return db.prepare('DELETE FROM devices WHERE id = ?').run(Number(id)).changes > 0;
    },

    // Retorna os arquivos a apagar e remove os registros antigos.
    purgeOlderThan(iso) {
      const files = db
        .prepare('SELECT s.file_path FROM snapshots s JOIN events e ON e.id = s.event_id WHERE e.received_at < ?')
        .all(iso)
        .map((r) => r.file_path);
      const { changes } = db.prepare('DELETE FROM events WHERE received_at < ?').run(iso);
      return { removed: changes, files };
    },

    listTenants() {
      return db.prepare(
        `SELECT t.id, t.name, t.moni_url, t.moni_username, t.moni_empresa, t.moni_conjunto, t.moni_enabled,
                t.moni_photo_base, t.moni_codes, t.created_at,
                CASE WHEN t.moni_password IS NOT NULL AND t.moni_password != '' THEN 1 ELSE 0 END AS has_password,
                (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id) AS devices,
                (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) AS users
         FROM tenants t ORDER BY t.id`
      ).all();
    },

    getTenant(id) {
      return db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id)) || null;
    },

    defaultTenant() {
      const id = Number(db.prepare("SELECT value FROM settings WHERE key = 'tenant.defaultId'").get()?.value);
      return (id && this.getTenant(id)) || db.prepare('SELECT * FROM tenants ORDER BY id LIMIT 1').get() || null;
    },

    saveTenant(input) {
      const name = String(input.name || '').trim();
      if (!name) throw new Error('Informe o nome da empresa');
      const now = new Date().toISOString();
      if (input.id) {
        const current = this.getTenant(input.id);
        if (!current) throw new Error('Empresa não encontrada');
        db.prepare(
          `UPDATE tenants SET name = ?, moni_url = ?, moni_username = ?, moni_password = ?, moni_empresa = ?,
             moni_conjunto = ?, moni_enabled = ?, moni_photo_base = ?, moni_codes = ? WHERE id = ?`
        ).run(
          name,
          String(input.moniUrl ?? current.moni_url ?? '').trim().replace(/\/+$/, ''),
          String(input.moniUsername ?? current.moni_username ?? '').trim(),
          input.moniPassword ? String(input.moniPassword) : current.moni_password,
          String(input.moniEmpresa ?? current.moni_empresa ?? '').trim(),
          String(input.moniConjunto ?? current.moni_conjunto ?? '').trim(),
          input.moniEnabled == null ? current.moni_enabled : (input.moniEnabled ? 1 : 0),
          String(input.moniPhotoBase ?? current.moni_photo_base ?? '').trim().replace(/\/+$/, ''),
          input.moniCodes == null ? current.moni_codes : JSON.stringify(input.moniCodes),
          Number(input.id)
        );
        return this.getTenant(input.id);
      }
      const id = Number(
        db.prepare(
          `INSERT INTO tenants (name, moni_url, moni_username, moni_password, moni_empresa, moni_conjunto,
             moni_enabled, moni_photo_base, moni_codes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          name,
          String(input.moniUrl || '').trim().replace(/\/+$/, ''),
          String(input.moniUsername || '').trim(),
          String(input.moniPassword || ''),
          String(input.moniEmpresa || '').trim(),
          String(input.moniConjunto || '').trim(),
          input.moniEnabled ? 1 : 0,
          String(input.moniPhotoBase || '').trim().replace(/\/+$/, ''),
          JSON.stringify(input.moniCodes || {}),
          now
        ).lastInsertRowid
      );
      return this.getTenant(id);
    },

    listUsers() {
      return db.prepare(
        `SELECT u.id, u.username, u.role, u.tenant_id, u.created_at, t.name AS tenant_name
         FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id ORDER BY u.username`
      ).all();
    },

    getUserByName(username) {
      return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim()) || null;
    },

    saveUser({ id, username, salt, hash, role, tenantId }) {
      const name = String(username || '').trim();
      if (!name) throw new Error('Informe o usuário');
      if (id) {
        const current = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
        if (!current) throw new Error('Usuário não encontrado');
        db.prepare('UPDATE users SET username = ?, salt = ?, hash = ?, role = ?, tenant_id = ? WHERE id = ?').run(
          name,
          salt || current.salt,
          hash || current.hash,
          role || current.role,
          tenantId === undefined ? current.tenant_id : tenantId,
          Number(id)
        );
        return db.prepare('SELECT id, username, role, tenant_id FROM users WHERE id = ?').get(Number(id));
      }
      if (!salt || !hash) throw new Error('Informe a senha');
      const newId = Number(
        db.prepare(
          'INSERT INTO users (username, salt, hash, role, tenant_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(name, salt, hash, role || 'user', tenantId || null, new Date().toISOString()).lastInsertRowid
      );
      return db.prepare('SELECT id, username, role, tenant_id FROM users WHERE id = ?').get(newId);
    },

    deleteUser(id) {
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
      if (!user) return false;
      if (user.role === 'superadmin') throw new Error('O superadmin não pode ser removido');
      return db.prepare('DELETE FROM users WHERE id = ?').run(Number(id)).changes > 0;
    },

    setDeviceTenant(id, tenantId) {
      if (!id || !tenantId) return;
      db.prepare('UPDATE devices SET tenant_id = ? WHERE id = ?').run(Number(tenantId), Number(id));
    },

    claimDevice(id, tenantId) {
      const device = this.getDevice(id);
      if (!device) return;
      if (device.tenant_id) return;
      this.setDeviceTenant(id, tenantId || this.defaultTenant()?.id);
    },

    claimLooseDevices(tenantId) {
      if (!tenantId) return;
      db.prepare('UPDATE devices SET tenant_id = ? WHERE tenant_id IS NULL').run(Number(tenantId));
    },
  };
}
