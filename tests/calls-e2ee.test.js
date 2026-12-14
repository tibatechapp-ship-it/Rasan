// calls-e2ee.test.js — F6: مظروف إشارات المكالمات المشفّر (web/calls.js)
//
// الضمانات المقيسة هنا:
// 1. الطرفان يشتقان نفس مفتاح AES-GCM-256 من ECDH هويتيهما + salt المكالمة.
// 2. AAD يربط المحادثة/المرسل/المستقبل/نوع الإشارة — أي عبث يفشل الفك.
// 3. أي تعديل على المظروف أو salt مختلف ⇒ فشل الفك (لا قبول صامت).
// 4. بصمة DTLS تُقرأ من SDP (تسافر داخل المظروف، لا يستبدلها الخادم).
// 5. المكالمات ممنوعة على .onion.
// 6. عقد المصدر: الخادم يمرّر sealed فقط ولا يعرف sdp/candidate، وapp.js
//    لا يرسل نصاً صريحاً، وcalls.js محمّل قبل app.js.

import { readSrc, loadGlobal } from './f5-helpers';

const b64 = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};

async function keypair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return {
    priv: b64(await crypto.subtle.exportKey('pkcs8', kp.privateKey)),
    pub: b64(await crypto.subtle.exportKey('spki', kp.publicKey)),
  };
}

const SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  'a=fingerprint:sha-256 AB:CD:EF:01:23:45:67:89:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
].join('\r\n');

describe('RasanCalls web module (F6)', () => {
  loadGlobal('web/calls.js');
  const C = globalThis.RasanCalls;

  it('both sides derive the same key and round-trip a sealed offer', async () => {
    const alice = await keypair();
    const bob = await keypair();
    const salt = C.newSalt();
    expect(C.SALT_BYTES).toBe(16);
    expect(salt).toMatch(/^[A-Za-z0-9+/]{20,24}={0,2}$/); // نفس CALL_SALT_RE في الخادم

    const kA = await C.callKey({ myIdentityPriv: alice.priv, peerIdentityPub: bob.pub, conversationId: 7, salt });
    const kB = await C.callKey({ myIdentityPriv: bob.priv, peerIdentityPub: alice.pub, conversationId: 7, salt });

    const sealed = await C.sealSignal(kA, { conversationId: 7, from: 1, to: 2, kind: 'offer' }, { sdp: SDP, fp: C.dtlsFingerprint(SDP) });
    expect(sealed).toMatch(/^c1:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(sealed).not.toContain('fingerprint');
    expect(sealed).not.toContain('127.0.0.1');

    const opened = await C.openSignal(kB, { conversationId: 7, from: 1, to: 2, kind: 'offer' }, sealed);
    expect(opened.sdp).toBe(SDP);
    expect(opened.fp).toBe(C.dtlsFingerprint(SDP));
  });

  it('AAD binds conversation, sender, receiver and signal kind', async () => {
    const alice = await keypair();
    const bob = await keypair();
    const salt = C.newSalt();
    const key = await C.callKey({ myIdentityPriv: alice.priv, peerIdentityPub: bob.pub, conversationId: 7, salt });
    const sealed = await C.sealSignal(key, { conversationId: 7, from: 1, to: 2, kind: 'offer' }, { sdp: SDP });

    await expect(C.openSignal(key, { conversationId: 8, from: 1, to: 2, kind: 'offer' }, sealed)).rejects.toThrow();
    await expect(C.openSignal(key, { conversationId: 7, from: 2, to: 1, kind: 'offer' }, sealed)).rejects.toThrow();
    await expect(C.openSignal(key, { conversationId: 7, from: 1, to: 2, kind: 'answer' }, sealed)).rejects.toThrow();
  });

  it('rejects tampered envelopes, wrong salt and malformed blobs', async () => {
    const alice = await keypair();
    const bob = await keypair();
    const salt = C.newSalt();
    const key = await C.callKey({ myIdentityPriv: alice.priv, peerIdentityPub: bob.pub, conversationId: 7, salt });
    const meta = { conversationId: 7, from: 1, to: 2, kind: 'ice' };
    const sealed = await C.sealSignal(key, meta, { candidate: '{"candidate":"x"}' });
    const [head, ct] = sealed.slice(3).split('.');

    const flipped = ct[5] === 'A' ? 'B' : 'A';
    const tampered = `c1:${head}.${ct.slice(0, 5)}${flipped}${ct.slice(6)}`;
    await expect(C.openSignal(key, meta, tampered)).rejects.toThrow();

    const otherSalt = C.newSalt();
    const wrongKey = await C.callKey({ myIdentityPriv: bob.priv, peerIdentityPub: alice.pub, conversationId: 7, salt: otherSalt });
    await expect(C.openSignal(wrongKey, meta, sealed)).rejects.toThrow();

    await expect(C.openSignal(key, meta, 'plain-sdp')).rejects.toThrow('call: bad envelope');
    await expect(C.openSignal(key, meta, 'c1:onlyiv')).rejects.toThrow('call: bad envelope');
  });

  it('refuses bad inputs instead of deriving a weak key', async () => {
    const alice = await keypair();
    const bob = await keypair();
    const salt = C.newSalt();
    await expect(C.callKey({ peerIdentityPub: bob.pub, conversationId: 7, salt })).rejects.toThrow('call: missing identity key');
    await expect(C.callKey({ myIdentityPriv: alice.priv, conversationId: 7, salt })).rejects.toThrow('call: missing identity key');
    await expect(C.callKey({ myIdentityPriv: alice.priv, peerIdentityPub: bob.pub, conversationId: 0, salt })).rejects.toThrow('call: bad conversation');
    await expect(C.callKey({ myIdentityPriv: alice.priv, peerIdentityPub: bob.pub, conversationId: 7, salt: 'AAAA' })).rejects.toThrow('call: bad salt');
    await expect(C.sealSignal(null, { conversationId: 7, from: 1, to: 2, kind: 'offer' }, {})).rejects.toThrow('call: no key');
    await expect(C.openSignal(null, { conversationId: 7, from: 1, to: 2, kind: 'offer' }, 'c1:a.b')).rejects.toThrow('call: no key');
  });

  it('extracts the DTLS fingerprint from SDP', async () => {
    const fp = C.dtlsFingerprint(SDP);
    expect(fp).toBe('sha-256 AB:CD:EF:01:23:45:67:89:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77');
    expect(C.dtlsFingerprint('v=0\r\n')).toBe(null);
    expect(C.dtlsFingerprint(null)).toBe(null);
  });

  it('blocks calls on onion hosts', async () => {
    const onion = 'a'.repeat(56) + '.onion';
    expect(C.callsAllowed(onion)).toBe(false);
    expect(C.callsAllowed('chat.example.org')).toBe(true);
  });

  it('server relays sealed envelopes only — never plaintext SDP/ICE', () => {
    const server = readSrc('server/server.js');
    expect(server).not.toMatch(/MAX_SDP_BYTES/);
    expect(server).not.toContain('MAX_ICE_BYTES');
    expect(server).toMatch(/MAX_SIGNAL_BYTES = 32768/);
    expect(server).toMatch(/MAX_SEALED_ICE_BYTES = 4096/);
    expect(server).toMatch(/const SEALED_RE = \/\^c1:/);
    expect(server).toMatch(/const CALL_SALT_RE = \/\^\[A-Za-z0-9\+\/\]\{20,24\}=\{0,2\}\$\//);
    expect(server).toMatch(/socket\.on\("call:offer", \(\{ conversationId, toUserId, sealed, salt, video \}/);
    expect(server).toMatch(/socket\.on\("call:answer", \(\{ toUserId, sealed \}/);
    expect(server).toMatch(/socket\.on\("call:ice", \(\{ toUserId, sealed \}/);
    expect(server).toMatch(/fromPub: socket\.user\.public_key \|\| null/);
    expect(server).not.toMatch(/target\.emit\("call:offer"[^\n]*\bsdp\b/);
    expect(server).not.toMatch(/target\.emit\("call:answer"[^\n]*\bsdp\b/);
    expect(server).not.toMatch(/target\.emit\("call:ice"[^\n]*\bcandidate\b/);
  });

  it('client never emits plaintext signaling and loads calls.js before app.js', () => {
    const app = readSrc('web/app.js');
    expect(app).not.toMatch(/emit\("call:offer", \{[^\n]*\bsdp\b/);
    expect(app).not.toMatch(/emit\("call:answer", \{[^\n]*\bsdp\b/);
    expect(app).not.toMatch(/emit\("call:ice", \{[^\n]*\bcandidate\b/);
    expect(app).toMatch(/sealed, salt: call\.salt/);
    expect(app).toMatch(/RasanIdentity\.tofuCheck\(from, fromPub\)/);
    const html = readSrc('web/index.html');
    const calls = html.indexOf('/calls.js');
    const appIdx = html.indexOf('/app.js');
    expect(calls).toBeGreaterThan(-1);
    expect(appIdx).toBeGreaterThan(-1);
    expect(calls).toBeLessThan(appIdx);
  });
});
