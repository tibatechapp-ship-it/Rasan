// F5 — الخزنة: ملف مشفّر بعبارة مرور (scrypt → AES-256-GCM) يخرج كملف عادي.
// يغطي: مظروف sealText/openText، رفض kdf غير مدعوم، عبارة قصيرة، salt/iv عشوائيان،
// الالتفاف على الأخطاء عند العبث، ملف create/open، parse/toFileText، والتنزيل.
import { loadGlobal, readSrc } from './f5-helpers';

const PW = 'correct horse battery staple';

beforeAll(() => {
  loadGlobal('web/crypto.js');
  loadGlobal('web/scrypt.js');
  loadGlobal('web/vault.js');
});

const V = () => globalThis.RasanVault;
const FAST = { N: 1024 };

describe('envelope (sealText / openText)', () => {
  it('round-trips UTF-8 text through scrypt + AES-GCM', async () => {
    const text = 'سرّ الدردشة: رسالة عربية مع رموز 🔐 و English mixed.';
    const env = await V().sealText(PW, text, FAST);
    expect(env.kdf).toBe('scrypt');
    expect(env.N).toBe(1024);
    expect(Buffer.from(env.salt, 'base64').length).toBe(16);
    expect(Buffer.from(env.iv, 'base64').length).toBe(12);
    expect(await V().openText(PW, env)).toBe(text);
  });

  it('uses a fresh salt and iv every time', async () => {
    const a = await V().sealText(PW, 'x', FAST);
    const b = await V().sealText(PW, 'x', FAST);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
  });

  it('rejects a wrong passphrase and a tampered ciphertext', async () => {
    const env = await V().sealText(PW, 'secret', FAST);
    await expect(V().openText('wrong passphrase!!', env)).rejects.toThrow();
    const bytes = Buffer.from(env.ct, 'base64');
    bytes[0] ^= 0xff;
    await expect(V().openText(PW, { ...env, ct: bytes.toString('base64') })).rejects.toThrow();
  });

  it('rejects an unsupported kdf and a short passphrase', async () => {
    await expect(V().openText(PW, { kdf: 'pbkdf2', salt: 'AA==', iv: 'AA==', ct: 'AA==' }))
      .rejects.toThrow(/unsupported kdf/);
    await expect(V().sealText('short', 'x', FAST)).rejects.toThrow(/passphrase too short/);
  });

  it('records its cost parameters so another device can open it', async () => {
    const env = await V().sealText(PW, 'portable', { N: 2048, r: 8, p: 1 });
    expect(env).toMatchObject({ kdf: 'scrypt', N: 2048, r: 8, p: 1, iterations: 2048 });
    expect(await V().openText(PW, env)).toBe('portable');
  });
});

describe('vault file (create / open)', () => {
  it('wraps data in a labelled file and opens it with the passphrase', async () => {
    const data = { myKeypair: { publicKey: 'pub', privateKey: 'priv' }, chats: ['a', 'b'] };
    const file = await V().create({ passphrase: PW, data, label: 'هاتفي القديم' });
    expect(file.format).toBe('rasan-vault');
    expect(file.v).toBe(1);
    expect(file.label).toBe('هاتفي القديم');

    // الملف نفسه لا يكشف البيانات — المفتاح داخل ct فقط.
    const onDisk = V().toFileText(file);
    expect(onDisk).not.toContain('myKeypair');
    expect(onDisk).not.toContain('priv');

    const opened = await V().open({ vault: file, passphrase: PW });
    expect(opened).toMatchObject({ label: 'هاتفي القديم', data });
  });

  it('refuses a wrong passphrase and a non-vault file', async () => {
    const file = await V().create({ passphrase: PW, data: { a: 1 } });
    await expect(V().open({ vault: file, passphrase: 'not the passphrase' })).rejects.toThrow();
    await expect(V().open({ vault: { format: 'other' }, passphrase: PW }))
      .rejects.toThrow(/not a rasan vault/);
  });

  it('create defaults to the documented scrypt cost (N=32768)', async () => {
    const file = await V().create({ passphrase: PW, data: { a: 1 } });
    expect(file).toMatchObject({ kdf: 'scrypt', N: 32768, r: 8, p: 1 });
  }, 20000);
});

describe('file text helpers', () => {
  it('toFileText -> parse round-trips and rejects foreign JSON', async () => {
    const file = await V().create({ passphrase: PW, data: { z: 9 } });
    const text = V().toFileText(file);
    expect(JSON.parse(text).format).toBe('rasan-vault');
    expect(V().parse(text)).toMatchObject({ format: 'rasan-vault' });
    expect(() => V().parse('{"format":"nope"}')).toThrow(/not a rasan vault/);
  });

  it('download builds a JSON blob and clicks an anchor with the filename', async () => {
    const file = await V().create({ passphrase: PW, data: { z: 1 } });
    const calls = { created: 0, revoked: 0, clicked: 0 };
    const saved = {
      create: URL.createObjectURL, revoke: URL.revokeObjectURL,
      click: HTMLAnchorElement.prototype.click,
    };
    URL.createObjectURL = () => { calls.created++; return 'blob:mock'; };
    URL.revokeObjectURL = () => { calls.revoked++; };
    HTMLAnchorElement.prototype.click = () => { calls.clicked++; };
    try {
      V().download(file, 'backup.vault.json');
      expect(calls).toEqual({ created: 1, revoked: 0, clicked: 1 });
    } finally {
      URL.createObjectURL = saved.create;
      URL.revokeObjectURL = saved.revoke;
      HTMLAnchorElement.prototype.click = saved.click;
    }
  });
});

describe('source contract', () => {
  it('vault and backup share the same primitive and constants', () => {
    const src = readSrc('web/vault.js');
    expect(src).toContain('const FORMAT = "rasan-vault"');
    expect(src).toContain('N: 32768, r: 8, p: 1');
    expect(src).toContain('AES-GCM');
  });
});
