# Stage 0 Baseline Report — Rasan (Google Play Compliance)

- Branch: `release/google-play-compliance`
- Base commit inspected: `f45946c` (`feat/multiplatform-mesh-vpn`)
- Open PRs noted: #33 (`fix/multiplatform...`), #34 (`chore/secure-to...`) — untouched in this branch
- Android `applicationId` / `namespace`: `com.rasan.rasan_mobile`
- Android `minSdk`: `maxOf(23, flutter.minSdkVersion)`
- Android `compileSdk` / `targetSdk`: driven by Flutter SDK defaults (`flutter.compileSdkVersion`, `flutter.targetSdkVersion`) — pending build verification for API 36
- Release signing: currently `signingConfigs.getByName("debug")` (release blocker)
- Manifest flags/permissions noted: `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE`, `CAMERA`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `BLUETOOTH`, `BLUETOOTH_CONNECT`, `WAKE_LOCK`, `POST_NOTIFICATIONS`, and `android:usesCleartextTraffic="true"`
- Existing assets found: `mobile/docs/store/listing-ar.md`, `mobile/docs/store/listing-en.md`, `server/privacy.js`, `tests/privacy.test.js`
