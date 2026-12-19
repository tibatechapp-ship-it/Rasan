# الترحيل (Migrations) — تغييرات المخطط التي تحتاج انتباهاً عند النشر

كل ترحيل هنا **تلقائي ولا يحتاج خطوة يدوية**: يعمل عند فتح القاعدة (`server/db.js`)
ويكون idempotent (تكرار التشغيل لا يغيّر شيئاً). الغرض من الصفحة أن يعرف المشغّل ماذا
يحدث، وكم يستغرق، وكيف يتحقق.

---

## M1 — رقم تسلسل لكل جهاز (F1 / T11) — 2026-12

### ماذا يتغيّر
أعمدة جديدة على `messages`:

| العمود | النوع | المعنى |
|---|---|---|
| `sender_device` | TEXT | معرّف جهاز المرسل `d<32 hex>`، أو `"legacy"` للصفوف القديمة |
| `counter` | INTEGER | رقم الرسالة داخل (المحادثة، المرسل، الجهاز) يبدأ من 1 |
| `aad_version` | INTEGER | `1` = AAD قديم (conv/from/type/nonce)، `2` = يضيف device+counter |

فهرس جديد:

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_seq
  ON messages (conversation_id, sender_device, counter)
  WHERE sender_device IS NOT NULL AND counter IS NOT NULL;
```

الرسائل الجديدة تعمل بـ`aad_version = 2`؛ كل صف سابق يبقى `1` ويُفك بالصيغة القديمة
(توافق خلفي كامل، لا إعادة تشفير ولا فقدان رسائل).

### ماذا يفعل الترحيل عند الإقلاع
1. يضيف الأعمدة إن لم تكن موجودة (`ALTER TABLE ... ADD COLUMN` محروس بفحص `PRAGMA table_info`).
2. `backfillMessageSequences()`: يملأ الصفوف التي `sender_device IS NULL` بـ
   - `sender_device = 'legacy'`
   - `aad_version = 1`
   - `counter` = تسلسل تصاعدي **لكل محادثة** مرتّب بـ`(time, id)`، ويبدأ من
     `MAX(counter)` الموجود مسبقاً في تلك المحادثة (فتحصين ضد تشغيل جزئي/متكرر).
3. ينشئ `idx_msg_seq` **بعد** الـbackfill — وإلا فشل الفهرس الفريد على صفوف بلا قيمة.

التكلفة: مسح واحد لجدول `messages` (بحسب حجمه)، مرة واحدة فقط — بعدها كل الصفوف لها
`sender_device` فيصبح الـbackfill لا-شيئاً (WHERE لا يطابق شيئاً).

### التحقق بعد النشر
```bash
# لا صفوف بلا جهاز/عدّاد
sqlite3 rasan.db "SELECT COUNT(*) FROM messages WHERE sender_device IS NULL OR counter IS NULL;"   # => 0

# توازن الإصدارات
sqlite3 rasan.db "SELECT aad_version, COUNT(*) FROM messages GROUP BY aad_version;"                 # => 1: N، 2: M

# الفهرس موجود
sqlite3 rasan.db "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_msg_seq';"        # => idx_msg_seq
```

### ملاحظات تشغيلية
- **لا خطوة توافق مطلوب** على المتصفحات القديمة: عميل قديم لا يرسل `senderDevice`/
  `counter`، فيقبل الخادم رسالته بلا seq (`aad_version = 1`). النتيجة: رسائل العميل
  القديم لا تُفحص للتسلسل — تُحرس عند تحديثه. لا رفض ولا تعطّل.
- **النسخ الاحتياطي قبل الترقية** معتاد: `cp rasan.db rasan.db.bak-$(date +%F)`.
- **تراجع (rollback)**: الأعمدة إضافية ولا يقرأها كود أقدم — إعادة تشغيل الإصدار السابق
  آمنة (تُهمل الأعمدة والفهرس). لا حذف أعمدة تلقائي.
- **الأجهزة**: `sender_device` مشتق من IndexedDB على العميل (`deviceId`)، فلا يوجد مفتاح
  يُدار على الخادم ولا سر جديد في الترحيل. الرسائل القديمة تبقى `legacy` للأبد — وهذا
  مقصود: تُعاد قراءتها كحقيقة تاريخية لا كنطاق تسلسل حي.

---

## M2 — X3DH + Double Ratchet (F2 / T3) — 2026-12

### ماذا يتغيّر
**جداول جديدة (مفاتيح عامة فقط):**

| الجدول | الغرض | أعمدة أساسية |
|---|---|---|
| `prekey_bundles` | حزمة prekey عامة لكل (مستخدم, جهاز) | `user_id, device_id, identity_key, ik_sign, spk_id, spk_pub, spk_sig, updated_at` |
| `prekey_one_time` | OPK عامة أحادية الاستخدام | `user_id, device_id, opk_id, opk_pub, consumed_at` |
| `conversation_ratchet` | حالة ratchet عامة/تعريفية للمحادثة | `conv_id, device_a, device_b, created_at` |

**أعمدة جديدة على `messages` (بيانات نقل/ترتيب ratchet، ليست أسرار):**

| العمود | النوع | المعنى |
|---|---|---|
| `ratchet_pub` | TEXT | مفتاح DH العام الحالي للمرسل |
| `msg_num` | INTEGER | رقم الرسالة داخل سلسلة ratchet |
| `pn` | INTEGER | طول السلسلة السابقة |
| `x3dh_hdr` | TEXT | رأس X3DH (JSON) لأول رسائل الجلسة |

> لا تُخزَّن مفاتيح ratchet الخاصة على الخادم. الحالة الخاصة (`RasanRatchet`/prekeys الخاصة) تبقى على العميل (IndexedDB/local storage).

### ماذا يفعل الترحيل عند الإقلاع
1. ينشئ الجداول الجديدة `IF NOT EXISTS`.
2. يضيف أعمدة ratchet على `messages` بشكل idempotent.
3. لا backfill لمفاتيح ratchet القديمة (لا مفاتيح قديمة للاسترجاع). الرسائل القديمة تبقى `aad_version=1/2` وتُفك بمسارها القديم؛ الرسائل الجديدة التي تمر ratchet تحمل حقول ratchet + `aadVersion=3`.

### التحقق بعد النشر
```bash
sqlite3 rasan.db ".tables" | grep prekey
sqlite3 rasan.db "PRAGMA table_info(messages);" | grep ratchet
sqlite3 rasan.db "SELECT COUNT(*) FROM prekey_bundles;"
```
وتحقق وظيفي: جلسة جديدة تنتج `aadVersion=3` ورسائل ratchet تُفك على الطرفين.

### rollback
- آمن تشغيلياً: الكود الأقدم يتجاهل الجداول/الأعمدة الإضافية.
- rollback كامل يتطلب استعادة نسخة DB قبل الترقية (`.bak`) وعدم تشغيل إصدار F2.
- لا تحذف الأعمدة يدوياً على الإنتاج إلا مع خطة رجوع واضحة (SQLite لا يدعم DROP COLUMN بسهولة لكل الإصدارات).

## M3 — `real_time` + فهرس الصفحات (F4، 2026-12-13)

| العمود/الفهرس | النوع | المعنى |
|---|---|---|
| `messages.real_time` | INTEGER | الوقت الحقيقي وقت الإرسال؛ العمود العام `time` يُخزَّن **مُزاحاً** ±5 أيام |
| `idx_msg_conv_page` | INDEX | `(conversation_id, time DESC, msg_num DESC, id DESC)` لترقيم keyset مركّب |

**ما يفعله الترحيل عند الإقلاع:** يضيف `real_time` إن لم يوجد، ثم
`UPDATE messages SET real_time = time WHERE real_time IS NULL` (مرة واحدة)، ثم ينشئ الفهرس.
idempotent بالكامل — إعادة التشغيل لا تغيّر شيئاً.

**التحقق بعد النشر:**
```bash
sqlite3 rasan.db "PRAGMA table_info(messages);" | grep real_time
sqlite3 rasan.db "SELECT COUNT(*) FROM messages WHERE real_time IS NULL;"   # يجب 0
sqlite3 rasan.db "PRAGMA index_list(messages);" | grep idx_msg_conv_page
```

**ملاحظات:**
- المظروف `r4:` على العميل هو مصدر الوقت الحقيقي للرسائل **الجديدة**؛ الصفوف القديمة
  تحصل على `real_time = time` (وقتها الأصلي قبل الإزاحة) — لا فقد بيانات.
- لا rollback مدمر: الكود الأقدم يتجاهل العمود/الفهرس الإضافيين.
- `time` بعد F4 ليس زمن إرسال حقيقياً لأي رسالة جديدة — لا تبنِ عليه أي منطق أعمال؛ استخدم `real_time`.

## سياسة إهلاك AAD v1/v2

- **الأساس**: الرسائل بصيغة AAD v1 (بلا device/counter) و v2 (بلا ratchet) تبقى مقبولة للتوافق الرجعي.
  كلتاهما بلا **forward secrecy** — أي تسريب مفتاح مستقبلي يكشف رسائل سابقة.
- **البوابة**: `MIN_AAD_VERSION` (متغير بيئة، افتراضي `1` = لا تغيير).
  المشغّل يرفعها إلى `3` لرفض أي رسالة v1/v2 من العملاء.
- **الخطة المقترحة**:
  1. الآن — `MIN_AAD_VERSION=1` (لا تغيير، الافتراضي).
  2. 2026-Q2 — `MIN_AAD_VERSION=2` (رفض v1؛ العملاء المحدّثون يرسلون v2+).
  3. 2026-Q3 — `MIN_AAD_VERSION=3` (رفض v1/v2؛ ratchet إلزامي).
- **الرفض**: `message:rejected{aad_version_deprecated, aadVersion, min}`.
  العميل يعرف أنه يجب التحديث؛ لا كسر صامت.
- **التوثيق المرتبط**: `docs/security/threat-model-rasan.md` (T3/T11)، `SECURITY.md`.
