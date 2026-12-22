import crypto from 'node:crypto';

const COOKIE = 'monitsec';
const SESSION_MS = 7 * 24 * 3600e3;
const SCRYPT_KEYLEN = 32;

// Conta inicial do painel. A senha fica só como hash.
const INITIAL_USER = 'superadmin';
const INITIAL_SALT = 'e73b63a82d1b352a547428a847ab5680';
const INITIAL_HASH = '90463350149f47599e49c6e9bf342058f1305893bf6915f6078449a03451de36';

function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN);
}

function safeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function createAuth(db) {
  if (!db.getSetting('auth.user')) {
    db.setSetting('auth.user', INITIAL_USER);
    db.setSetting('auth.salt', INITIAL_SALT);
    db.setSetting('auth.hash', INITIAL_HASH);
  }
  const seeded = db.getUserByName(db.getSetting('auth.user') || INITIAL_USER);
  if (seeded && (!seeded.salt || !seeded.hash)) {
    db.saveUser({ id: seeded.id, username: seeded.username, salt: db.getSetting('auth.salt'), hash: db.getSetting('auth.hash'), role: 'superadmin', tenantId: null });
  }

  const sessions = new Map();
  const failures = new Map();

  function readCookie(req) {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return '';
  }

  function sessionOf(req) {
    const token = readCookie(req);
    const session = token && sessions.get(token);
    if (!session) return null;
    if (session.expires < Date.now()) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  function sessionUser(req) {
    return sessionOf(req)?.user || null;
  }

  function setSession(res, account) {
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, {
      user: account.username,
      role: account.role,
      tenantId: account.tenant_id || null,
      expires: Date.now() + SESSION_MS,
    });
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
  }

  function clearSession(req, res) {
    const token = readCookie(req);
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  }

  function tooMany(ip) {
    const hit = failures.get(ip);
    if (!hit) return false;
    if (hit.until && hit.until > Date.now()) return true;
    if (hit.until && hit.until <= Date.now()) failures.delete(ip);
    return false;
  }

  function noteFailure(ip) {
    const hit = failures.get(ip) || { n: 0, until: 0 };
    hit.n += 1;
    if (hit.n >= 8) hit.until = Date.now() + 60_000;
    failures.set(ip, hit);
  }

  return {
    user: sessionUser,
    session: sessionOf,
    hashPassword(password) {
      const salt = crypto.randomBytes(16).toString('hex');
      return { salt, hash: hashPassword(password, salt).toString('hex') };
    },
    requireSuper(req, res, next) {
      const session = sessionOf(req);
      if (session?.role === 'superadmin') return next();
      res.status(403).json({ error: 'Só o superadmin acessa as empresas' });
    },
    login(req, res) {
      const ip = req.ip || req.socket.remoteAddress || '';
      if (tooMany(ip)) return { ok: false, error: 'Muitas tentativas. Espere um minuto.' };
      const user = String(req.body?.user || '').trim();
      const password = String(req.body?.password || '');
      const account = db.getUserByName(user);
      const salt = account?.salt || INITIAL_SALT;
      const savedHash = account?.hash || '';
      const given = hashPassword(password, salt);
      const passOk = savedHash && safeEqual(given, Buffer.from(savedHash, 'hex'));
      if (!account || !passOk) {
        noteFailure(ip);
        return { ok: false, error: 'Usuário ou senha inválidos.' };
      }
      failures.delete(ip);
      setSession(res, account);
      return { ok: true, user: account.username, role: account.role, tenantId: account.tenant_id || null };
    },
    logout: clearSession,
    require(req, res, next) {
      if (sessionUser(req)) return next();
      if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Faça login para continuar' });
      res.redirect('/login');
    },
  };
}
