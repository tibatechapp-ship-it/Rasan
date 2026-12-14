// F4 — إخفاء النوع (القرار 1): الخادم لا يرى/يخزّن/يبثّ إلا type="text"؛ النوع
// الحقيقي يسافر داخل المظروف المشفّر (ty) وعلى العميل من unwrapEnvelope.
// AAD v4 يربط الهوية بوسم ثابت "sealed" فلا يتغيّر الوسم بتغيّر النوع.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8');
const cryptoSrc = read('web/crypto.js');
const appSrc = read('web/app.js');
const serverSrc = read('server/server.js');

beforeAll(() => {
  const mk = (src, name) => new Function('window', `${src}\nreturn window.${name};`);
  globalThis.RasanCrypto = mk(cryptoSrc, 'RasanCrypto')({});
});

const C = () => globalThis.RasanCrypto;

describe('المظروف يحمل النوع الحقيقي، والوسم محايد', () => {
  it('wrapEnvelope/unwrapEnvelope يعيدان النوع الحقيقي لكل أنواع الرسائل', () => {
    for (const type of ['text', 'file', 'poll', 'location']) {
      const env = C().wrapEnvelope('محتوى', 1799999999999, type);
      const out = C().unwrapEnvelope(env);
      expect(out.type).toBe(type);
      expect(out.text).toBe('محتوى');
      expect(out.realTime).toBe(1799999999999);
    }
  });

  it('النوع المجهول يسقط إلى "text" والفك الفاشل لا ينتج نوعاً', () => {
    expect(C().unwrapEnvelope(C().wrapEnvelope('x', 1799999999999, 'weird')).type).toBe('text');
    const tampered = C().unwrapEnvelope('r4:not-base64!!');
    expect(tampered.type).toBe(null);
  });

  it('AAD v4 يستخدم وسم "sealed" فلا يتغيّر الوسم بتغيّر النوع الحقيقي', () => {
    const base = { conversationId: 5, senderId: 7, senderDevice: 'd0123456789abcdef', nonce: 'a'.repeat(32), counter: 2 };
    const asText = C().messageAadV4({ ...base, type: 'text' });
    const asFile = C().messageAadV4({ ...base, type: 'file' });
    expect(asText).toBe(asFile);
    expect(asText).toContain('type:sealed');
    expect(asText).not.toContain('type:text');
    expect(asText).not.toContain('type:file');
    // رأس ratchet مربوط حين يوجد
    expect(C().messageAadV4({ ...base, ratchetPub: 'rk', msgNum: 3 })).toContain('|ratchet:rk|n:3');
  });
});

describe('الخادم: type="text" دائماً مع قبول aad_version=4', () => {
  it('يخزّن ويبثّ "text" مهما كان نوع الحمولة المعلن', () => {
    expect(serverSrc).toMatch(/const storedType = "text";/);
    expect(serverSrc).toMatch(/run\(conversationId, uid, storedType,/);
    expect(serverSrc).toMatch(/type: storedType, ciphertext, iv/);
    // لا يمرّر payload.type إلى الصف أو البث (إلا كتعليق)
    expect(serverSrc).not.toMatch(/run\(conversationId, uid, payload\.type/);
  });

  it('aad_version=4 يُقبل فقط عند اكتمال الربط (جهاز+عدّاد) وإلا v3/v2/v1', () => {
    expect(serverSrc).toMatch(/const declaredAad = Number\(payload\?\.aadVersion\)/);
    expect(serverSrc).toMatch(/const aadVersion = hasSeq\s*\? \(declaredAad === 4 \? 4 : hasRatchet \? 3 : 2\)\s*: 1;/);
    expect(serverSrc).toMatch(/authRequired/);
  });

  it('إشعارات الدفع لا تحمل نوع الرسالة الحقيقي', () => {
    const notifSrc = read('server/notifications.js');
    expect(notifSrc).not.toMatch(/payload\.type\b/);
    expect(notifSrc).not.toMatch(/meta\.type\b/);
  });
});

describe('العميل: نوع "text" على السلك، والنوع الحقيقي بعد الفك', () => {
  it('wireMessage يفرض type="text" على البث وعند إعادة إرسال outbox', () => {
    expect(appSrc).toMatch(/function wireMessage\(payload\) \{[\s\S]{0,500}?out\.type = "text";/);
    expect(appSrc).toMatch(/if \(!k\.startsWith\("_"\).*\) out\[k\] = v;/); // الحقول المحلية لا تعبر السلك
    expect(appSrc).toMatch(/state\.outbox\.push\(\{ \.\.\.payload, _preview[^\n]*\);\s*saveOutbox\(\);\s*flushOutbox\(\);/); // F4: الإرسال من الطابور فقط
    expect(appSrc).toMatch(/state\.socket\.emit\("message", wireMessage\(item\)\);/);
  });

  it('sealMessage يلفّ النوع الحقيقي داخل المظروف قبل التشفير', () => {
    expect(appSrc).toMatch(/RasanCrypto\.wrapEnvelope\(plaintext, realTime, type\)/);
    expect(appSrc).toMatch(/aadVersion: 4, realTime/);
  });

  it('فك الرسائل يطبّق النوع من المظروف قبل تفريع العرض', () => {
    expect(appSrc).toMatch(/if \(env\.type\) m\.type = env\.type;/);
    // مسار الاستقبال: mm يفكّ قبل فروع file/text
    const socket = appSrc.slice(appSrc.indexOf('state.socket.on("message",'), appSrc.indexOf('state.socket.on("message:deleted"'));
    // decryptMessage يفتح المظروف ويضع m.type، ثم يفرّع المعالج على النوع
    expect(appSrc).toMatch(/async function decryptMessage\([\s\S]{0,600}?unwrapEnvelope/);
    expect(socket).toMatch(/const text = await decryptMessage\(msg\);/);
    expect(socket.indexOf('await decryptMessage(msg)')).toBeLessThan(socket.indexOf('msg.type === "file"'));
  });

  it('مسار التعديل يلفّ النص بالنوع الحقيقي نفسه ويعيد النوع عند الفك', () => {
    expect(appSrc).toMatch(/const editEnvelope = RasanCrypto\.wrapEnvelope\(newText\.trim\(\), Date\.now\(\), m\.type\)/);
    expect(appSrc).toMatch(/const envEdit = RasanCrypto\.unwrapEnvelope\(text\);/);
  });
});
