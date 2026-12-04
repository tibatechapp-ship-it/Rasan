import 'dart:io' show Platform;

class Config {
  static const String _envApi = String.fromEnvironment('API_BASE', defaultValue: '');

  static String get defaultApiBase {
    if (_envApi.isNotEmpty) return _envApi;
    if (Platform.isWindows || Platform.isLinux) {
      return 'http://127.0.0.1:3000';
    }
    return 'http://10.0.2.2:3000';
  }

  static String apiBase = defaultApiBase;
  static const int maxFileSize = 30 * 1024 * 1024;

  static bool vpnProxyEnabled = false;
  static String proxyHost = '127.0.0.1';
  static int proxyPort = 10808;

  static const String turnUrl = String.fromEnvironment(
    'TURN_URL',
    defaultValue: 'turns:your-rasan-domain.com:443?transport=tcp',
  );
  static const String turnUsername = String.fromEnvironment('TURN_USER', defaultValue: '');
  static const String turnPassword = String.fromEnvironment('TURN_PASS', defaultValue: '');
}
