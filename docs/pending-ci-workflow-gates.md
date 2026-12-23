# بوابات CI ومسارات البناء — جاهزة للنسخ (2026-12-05)

ثلاثة ملفات `.github/workflows/` تعذّر رفعها آلياً: تطبيق GitHub الموصول يملك صلاحية
**Contents: write** فقط، وتعديل ملفات الـworkflows يتطلب **Workflows: write**
(403: `Resource not accessible by integration`). و`actions_run_trigger` يحتاج
**Actions: write** (403 على dispatch) — فلم أستطع تشغيل المسارات يدوياً للتحقق.

المحتوى أدناه هو **الملفات النهائية الجاهزة** — انسخها فوق الحالية، أو امنح التطبيق
صلاحية Workflows: write واطلب التطبيق.

---

## 1) `.github/workflows/ci.yml` — استبدل الملف كاملاً

```yaml
name: ci
on:
  push: { branches: [main] }
  pull_request:

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24, 26]
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: ${{ matrix.node }}
          cache: npm

      # Fail closed: a missing package.json / test script is an ERROR, never a silent skip.
      - name: Verify the test surface exists
        run: |
          test -f package.json || { echo "package.json missing"; exit 1; }
          node -e "const s=require('./package.json').scripts||{}; if(!s.test){console.error('no test script');process.exit(1)}"

      - name: Install
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
          # P6: اختبارات auth.js التشغيلية تستورد server/auth.js فعلياً — اعتماديات
          # الخادم (jsonwebtoken/bcryptjs/...) تُثبّت أيضاً وإلا فشل الاختبار في CI فقط
          # بMODULE_NOT_FOUND (محلياً server/node_modules موجود).
          if [ -f server/package-lock.json ]; then npm ci --prefix server --no-audit --no-fund; else npm install --prefix server --no-audit --no-fund; fi

      # بوابة ثغرات التبعيات: High/Critical تُفشل الوظيفة (fail-closed).
            # سلسلة الخادم مُراجعَة بعد ترقية multer إلى 2.x في هذا الالتزام.
      - name: Audit npm dependencies (high and critical)
        run: |
          npm audit --audit-level=high
          npm audit --prefix server --audit-level=high

      - name: Lint
        run: npm run lint

      - name: Test
        run: npm test

      # وحدات الويب (web/*.test.mjs) بنمط node:test — vitest.config.js
      # يستثنيها صراحةً، و«npm test» لا يغطيها؛ كانت تعمل محلياً فقط عبر
      # «npm run test:web» فتبقى بلا حارس في CI. هذه الخطوة تجعلها حاجزاً
      # في CI كما هي في verify.
      - name: Test: web units (node --test)
        run: npm run test:web

      # Full-history scan instead of push-range scans: gitleaks-action computes
      # <oldest-new-commit>^..<head>, which crashes ("unknown revision") when a
      # push introduces a root commit - git subtree add --squash creates exactly
      # such a parentless commit (see sila/). Docker keeps the tool pinned and
      # the scan exhaustive; exit 1 on any leak keeps the fail-closed contract.
      - name: Secrets
        run: |
          docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:latest \
            detect --source="/repo" --no-banner --redact --verbose

  # موديول صلة (sila/) وصل عبر git subtree وله package.json مستقل — بدون هذه
  # الوظيفة كان كوده يُدمج بلا أي اختبار في الـ CI الجذري.
  sila:
    name: sila (node)
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: sila
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: "24"
          cache: npm
          cache-dependency-path: sila/package-lock.json

      - name: Verify the test surface exists
        run: |
          test -f package.json || { echo "sila/package.json missing"; exit 1; }
          node -e "const s=require('./package.json').scripts||{}; if(!s.test){console.error('no test script in sila');process.exit(1)}"

      - name: Install
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

      - name: Lint
        run: npm run lint

      - name: Test
        run: npm test

      - name: Build
        run: npm run build

  # تطبيقا Flutter: mobile (تطبيق رسن) و sila/flutter_app (موديول صلة).
  flutter:
    name: flutter (${{ matrix.app }})
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        app: [mobile, sila/flutter_app]
    defaults:
      run:
        working-directory: ${{ matrix.app }}
    steps:
      - uses: actions/checkout@v7
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
          cache: true

      # ملفات المنصات (android/ ios/) مرفوعة إلى Git ضمن PR #14 —
      # flutter create . لا يجوز تشغيلها هنا إطلاقاً: هي أداة تهيئة
      # تُستخدم مرة واحدة عند بدء المشروع، وتشغيلها في كل build يعيد
      # توليد widget_test.dart ويكسر التخصيصات اليدوية. نتحقق فقط من
      # وجود المجلدات (mobile فقط — sila/flutter_app وحدة صلة بلا
      # مجلدات منصات).
      - name: Verify platform folders exist
        if: matrix.app == 'mobile'
        run: |
          test -d android || (echo "android/ missing" && exit 1)
          test -d ios || (echo "ios/ missing" && exit 1)

      - name: Pub get
        run: flutter pub get

      # أخطاء الكود تُفشل الخطوة؛ الملاحظات الأسلوبية (info/warning) لا تُفشل.
      - name: Analyze
        run: flutter analyze --no-fatal-infos --no-fatal-warnings

      - name: Test
        run: flutter test

```

### ما يضيفه (3 بوابات)

1. **16 اختبار وحدة ويب في CI** — `vitest.config.js` يستثني `**/web/*.test.mjs` صراحةً،
   و`ci.yml` كان ينفّذ `npm run lint` + `npm test` فقط؛ أي أن `web/session.test.mjs`
   و`web/export.test.mjs` لم تكونا تعمل في CI إطلاقاً — باب مفتوح بلا حارس.
2. **بوابة ثغرات التبعيات (fail-closed)** — `High`/`Critical` تُفشل الوظيفة.
3. **خطوط Node الثلاثة** — `node: [22, 24, 26]` مطابقة لـ `engines`.

## 2) `.github/workflows/demo-e2e.yml` — استبدل الملف كاملاً

```yaml
name: demo-e2e
# E2E صفحة التجربة العامة (أسبوع 2 من خارطة المنتَجة) — معلم آلي مستقل عن ci.yml:
# خادم حقيقي بقاعدة مؤقتة + Chromium حقيقي + رحلة زائر كاملة حتى رسالة مشفرة.
on:
  push:
    branches: ["main"]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  visitor-journey:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: "24"

      # اعتماديات الخادم الحقيقي (express/socket.io/...) — الـE2E يشغّله فعلاً
      - name: Install server deps
        run: |
          if [ -f server/package-lock.json ]; then npm ci --prefix server --no-audit --no-fund; else npm install --prefix server --no-audit --no-fund; fi

      # حزمة E2E معزولة عن الجذر عمداً — لا تمس حزمة اختبارات vitest إطلاقاً
      - name: Install e2e deps
        working-directory: e2e
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
          npx playwright install --with-deps chromium

      - name: Run visitor journey (Playwright)
        working-directory: e2e
        run: npx playwright test -c playwright.config.js

      - name: Upload failure report
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: playwright-report
          path: e2e/test-results/
          retention-days: 7

```

الفرق الوحيد: `actions/checkout@v4` → `@v7` و`actions/setup-node@v4` → `@v7`.

## 3) `.github/workflows/aab.yml` — استبدل الملف كاملاً (إصلاح جذر AAB)

```yaml
name: aab

# أسبوع 1 من خارطة المنتَجة: حزمة AAB قابلة للرفع على Google Play.
# يُبنى تلقائياً عند كل tag (v*) — الدليل القابل للتحقق: artifact جاهز
# في صفحة الـrun نفسها.
#
# تصحيح 2026-12-05: كان جسم الـheredoc (خصائص التوقيع) غير مُزاح داخل
# كتلة `run: |` فيُغلق الكتلة عند سطر `cat <<`، ويصبح باقي الملف YAML غير
# صالح ⇒ GitHub يرفض المسار قبل إنشاء أي وظيفة (0 jobs: التشغيلات #9، #10،
# #11 كلها فاشلة بلا وظائف). الحل: كتابة ملف الخصائص بـprintf بدل
# الـheredoc، فلا تحتاج أسطراً بعمود صفر داخل كتلة YAML.

on:
  push:
    tags: ["v*"]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  aab:
    name: Build Android App Bundle
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: mobile
    steps:
      - uses: actions/checkout@v7

      # Gradle/Kotlin في المشروع موجه على JVM 17 صراحة (build.gradle.kts)
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "17"

      - uses: subosito/flutter-action@v2
        with:
          channel: stable
          cache: true

      # ملاحظة أمنية للمستودع: لا flutter create . إطلاقاً — مجلدات
      # android/ مرفوعة إلى Git وتخصيصاتها يدوية.

      - name: Configure release signing (when secrets provided)
        env:
          ANDROID_KEYSTORE_BASE64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: ${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: ${{ secrets.ANDROID_KEY_PASSWORD }}
        run: |
          if [ -n "$ANDROID_KEYSTORE_BASE64" ] && [ -n "$ANDROID_KEYSTORE_PASSWORD" ] && [ -n "$ANDROID_KEY_ALIAS" ] && [ -n "$ANDROID_KEY_PASSWORD" ]; then
            mkdir -p android/app/upload-keystore
            echo "$ANDROID_KEYSTORE_BASE64" | base64 -d > android/app/upload-keystore/rasan-upload-key.jks
            printf 'storeFile=app/upload-keystore/rasan-upload-key.jks\nstorePassword=%s\nkeyAlias=%s\nkeyPassword=%s\n' "$ANDROID_KEYSTORE_PASSWORD" "$ANDROID_KEY_ALIAS" "$ANDROID_KEY_PASSWORD" > android/key.properties
            echo "Release signing configured from GitHub Secrets"
          else
            echo "Release signing secrets not set; build.gradle.kts will fall back to debug signing"
          fi

      - name: Pub get
        run: flutter pub get

      - name: Build App Bundle (release)
        run: flutter build appbundle --release

      - name: Collect store listing check
        run: |
          test -f "${{ github.workspace }}/mobile/docs/store/listing-ar.md" || (echo "mobile/docs/store/listing-ar.md missing" && exit 1)
          test -f "${{ github.workspace }}/mobile/docs/store/listing-en.md" || (echo "mobile/docs/store/listing-en.md missing" && exit 1)
          echo "store listing text assets present"

      - name: Upload AAB artifact
        uses: actions/upload-artifact@v4
        with:
          name: rasan-mobile-aab
          path: mobile/build/app/outputs/bundle/release/app-release.aab
          if-no-files-found: error

```

### لماذا كان AAB يفشل بـ«0 jobs»؟

**جذر حقيقي مكتشف في المراجعة**، وليس في التقييم الأول: في نسخة `aab.yml` الموجودة على
فرع الإصدار (`release/google-play-compliance`)، جسم الـheredoc (خصائص التوقيع) كان
**غير مُزاح**:

```
cat << 'PROPS' > android/key.properties
storeFile=app/upload-keystore/rasan-upload-key.jks
storePassword=ANDROID_KEYSTORE_PASSWORD
…            ← بعمود صفر: تُغلق كتلة `run: |` هنا
```

أسطر بعمود صفر تُنهي الكتلة الـYAML، فيصبح باقي الملف YAML غير صالح ⇒ **GitHub يرفض
المسار قبل إنشاء أي وظيفة** ⇒ `total_jobs: 0` و`conclusion: failure`. لذلك لم تكن
مشكلة Gradle ولا التوقيع: الملف نفسه كان مرفوضاً. (تشغيلات AAB الفاشلة: #9، #10، #11 —
كلها بـ0 وظائف.)

**الإصلاح**: كتابة ملف الخصائص بـ`printf` بدل الـheredoc (لا أسطر بعمود صفر)، والتأكد من
مسار قوائم المتجر عبر `${{ github.workspace }}` لا عبر `working-directory` نسبي،
وإلغاء خطوة `python3` (الاستبدال صار داخل printf) ⇒ سطح أقل.

> ملاحظة: ملف `aab.yml` على `main` سليم YAML — الخلل في نسخة فرع الإصدار فقط، وهو
> سبب إضافي لئلا يُدمج PR #35 قبل تصحيحه.

## 4) بديل عن النسخ اليدوي

امنح تطبيق GitHub هذه الصلاحيات (Repository settings → Installed apps → GitHub App →
Permissions):
- **Workflows**: Read and write ← لتعديل ملفات `.github/workflows/`
- **Actions**: Read and write ← لتشغيل المسارات يدوياً (dispatch) للتحقق من بناء AAB

بعدها اطلب التطبيق: تُرفع الملفات الثلاثة ويُشغَّل `aab` يدوياً على `main` أو على فرع
الإصدار، وتُوثَّق نتيجة البناء + بصمة الـartifact في CHANGELOG.