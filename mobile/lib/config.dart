import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';

class Config {
  static const String _envApi = String.fromEnvironment('API_BASE', defaultValue: '');

  // Local endpoints are development-only. Release builds deliberately have
  // no implicit endpoint and are validated before the application starts.
  static String get defaultApiBase {
    if (_envApi.isNotEmpty) return _envApi;
    if (kReleaseMode) return '';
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

  // TURN is optional; STUN-only operation remains available. Never ship a
  // fake hostname or silently claim relay connectivity is configured.
  static const String turnUrl = String.fromEnvironment('TURN_URL', defaultValue: '');
  static const String turnUsername = String.fromEnvironment('TURN_USER', defaultValue: '');
  static const String turnPassword = String.fromEnvironment('TURN_PASS', defaultValue: '');

  static void validateReleaseConfiguration() {
    if (!kReleaseMode) return;
    final uri = Uri.tryParse(apiBase);
    if (uri == null ||
        uri.scheme != 'https' ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty) {
      throw StateError(
        'Release configuration requires API_BASE to be an absolute HTTPS URL.',
      );
    }
    if (turnUrl.isNotEmpty &&
        (turnUsername.isEmpty || turnPassword.isEmpty)) {
      throw StateError(
        'TURN_URL requires both TURN_USER and TURN_PASS when configured.',
      );
    }
    if (turnUrl.isEmpty &&
        (turnUsername.isNotEmpty || turnPassword.isNotEmpty)) {
      throw StateError(
        'TURN_USER and TURN_PASS cannot be set without TURN_URL.',
      );
    }
  }
}
