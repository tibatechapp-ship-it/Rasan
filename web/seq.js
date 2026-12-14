// Rasan F1 — منطق أرقام التسلسل (seq numbers) لكل جهاز.
// نقي بلا DOM وبلا شبكة: يقرّر فقط هل الرسالة الواردة جديدة، مكررة، أو
// تسبقها فجوة، ويحتفظ بالعدّاد التالي للإرسال. وضعه في وحدة مستقلة مقصود:
// هو الجزء الذي يجب أن يكون قابلاً للاختبار وحده (tests/message-seq.test.js).
//
// المصطلحات:
//   senderDevice — معرّف جهاز يولّده العميل مرة واحدة (d + 32 hex) ويحفظه محلياً.
//   counter      — يبدأ من 1 ويتزايد 1 لكل رسالة من ذلك الجهاز في تلك المحادثة.
//   key          — `${conversationId}:${senderId}:${senderDevice}` للاستقبال،
//                  و`${conversationId}:${senderDevice}` للإرسال.
window.RasanSeq = (() => {
  const DEVICE_RE = /^d[0-9a-f]{16,62}$/;
  const MAX_COUNTER = 4294967295;
  const MAX_RECV_KEYS = 2000;

  function randHex(bytes) {
    const buf = crypto.getRandomValues(new Uint8Array(bytes));
    return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** معرّف جهاز جديد — 32 حرفاً hex بعد البادئة d (شكل يفرضه الخادم). */
  function newDeviceId() {
    return "d" + randHex(16);
  }

  function isValidDeviceId(id) {
    return typeof id === "string" && DEVICE_RE.test(id);
  }

  function isValidCounter(n) {
    return Number.isInteger(n) && n >= 1 && n <= MAX_COUNTER;
  }

  /** حالة جديدة فارغة (Map للإرسال، Map للاستقبال بحد أعلى للذاكرة). */
  function createState() {
    return { send: new Map(), recv: new Map() };
  }

  function sendKey(conversationId, deviceId) {
    return `${conversationId}:${deviceId}`;
  }
  function recvKey(conversationId, senderId, deviceId) {
    return `${conversationId}:${senderId}:${deviceId}`;
  }

  /** العدّاد التالي للإرسال = آخر ما عرفه العميل + 1 (يبدأ من 1). */
  function nextSendCounter(state, conversationId, deviceId) {
    const k = sendKey(conversationId, deviceId);
    return (state.send.get(k) || 0) + 1;
  }

  /** تثبيت عدّاد الإرسال (بعد نجاح الإرسال، أو من التاريخ عند إعادة التحميل). */
  function setSendCounter(state, conversationId, deviceId, counter) {
    if (!isValidCounter(counter)) return;
    const k = sendKey(conversationId, deviceId);
    if (counter > (state.send.get(k) || 0)) state.send.set(k, counter);
  }

  /**
   * تصنيف عدّاد وارد بلا تعديل الحالة:
   *   new  → التالي بالضبط أو أول رسالة من هذا الجهاز (gap = كم فُقد قبله)
   *   dup  → مكرر/أقدم (إعادة بث) — لا يُعرض ولا يُحتسب
   *   gap  → يقفز فوق أرقام لم تُرَ (حذف خفي أو إعادة ترتيب)
   */
  function classify(prev, counter) {
    if (!isValidCounter(counter)) return { status: "invalid", missing: 0 };
    if (prev == null) return { status: "new", missing: counter > 1 ? counter - 1 : 0 };
    if (counter <= prev) return { status: "dup", missing: 0 };
    if (counter === prev + 1) return { status: "new", missing: 0 };
    return { status: "gap", missing: counter - prev - 1 };
  }

  /**
   * تسجيل رسالة واردة: يصنّفها ويقدّم العدّاد عند القبول (new/gap).
   * المكرر لا يحرّك شيئاً، والفجوة تُعتمد كموضع جديد (وإلا بقيت كل رسالة
   * تالية فجوةً إلى الأبد) مع إبلاغ العميل بعدد المفقود لعرضه/إعادة الجلب.
   */
  function noteReceived(state, { conversationId, senderId, senderDevice, counter }) {
    if (!isValidDeviceId(senderDevice)) return { status: "invalid", missing: 0 };
    const k = recvKey(conversationId, senderId, senderDevice);
    const res = classify(state.recv.get(k), counter);
    if (res.status === "new" || res.status === "gap") {
      state.recv.set(k, counter);
      capRecv(state);
    }
    return res;
  }

  /** حد ذاكرة موحّد: الحذف يخفض الدقة لسياقات قديمة جداً فقط (لا يمسّ النشطة). */
  function capRecv(state) {
    if (state.recv.size <= MAX_RECV_KEYS) return;
    const first = state.recv.keys().next().value;
    if (first !== undefined) state.recv.delete(first);
  }

  /** بذر عدّاد استقبال من التاريخ (أعلى رقم مرئي) — بلا تقارير فجوات ماضية. */
  function seedReceived(state, { conversationId, senderId, senderDevice, counter }) {
    if (!isValidDeviceId(senderDevice) || !isValidCounter(counter)) return;
    const k = recvKey(conversationId, senderId, senderDevice);
    if (counter > (state.recv.get(k) || 0)) {
      state.recv.set(k, counter);
      capRecv(state);
    }
  }

  // F4 (zero-metadata): ترتيب العرض. الخادم يرتّب على time الخارجي (المُزاح
  // ±5 أيام) فيمكن أن يقدّم رسالتين متزامنتين بترتيب غير صحيح. العميل يعيد
  // الترتيب داخل الصفحة بـrealTime (يُستعاد من مظروف الرسالة بعد الفك) ثم
  // عدّاد الجهاز (T11) ثم msg_num ثم id — ترتيب كليّ وحتميّ لا يعتمد على
  // الوقت المكشوف. الرسائل القديمة (بلا مظروف) لها time صادق غير مُزاح،
  // والرسائل التي فشل فكّها فقط تسقط إلى time المُزاح كحلٍّ أخير معلن.
  function displayTime(m) {
    const real = Number(m?.realTime);
    if (Number.isFinite(real) && real > 0) return real;
    const outer = Number(m?.time);
    return Number.isFinite(outer) ? outer : 0;
  }
  function compareForDisplay(a, b) {
    const ta = displayTime(a);
    const tb = displayTime(b);
    if (ta !== tb) return ta - tb;
    const ca = isValidCounter(a?.counter) ? a.counter : 0;
    const cb = isValidCounter(b?.counter) ? b.counter : 0;
    if (ca !== cb) return ca - cb;
    const na = Number.isInteger(a?.msgNum) && a.msgNum >= 0 ? a.msgNum : -1;
    const nb = Number.isInteger(b?.msgNum) && b.msgNum >= 0 ? b.msgNum : -1;
    if (na !== nb) return na - nb;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  }
  function sortForDisplay(list) {
    return Array.isArray(list) ? [...list].sort(compareForDisplay) : [];
  }

  return {
    DEVICE_RE, MAX_COUNTER, newDeviceId, isValidDeviceId, isValidCounter,
    createState, sendKey, recvKey, nextSendCounter, setSendCounter,
    classify, noteReceived, seedReceived,
    displayTime, compareForDisplay, sortForDisplay,
  };
})();
