import 'dart:async';
import 'dart:io' show Platform;
import 'push_api.dart';

class PushService {
  PushService._();
  static final PushService instance = PushService._();

  final PushApi api = PushApi();
  bool _initialized = false;

  Stream<dynamic> get onForegroundMessage => const Stream.empty();
  String? get token => null;
  bool get isInitialized => _initialized;

  Future<void> initialize() async {
    _initialized = true;
  }

  Future<void> setAuthToken(String? jwt) async {
    api.setAuthToken(jwt);
  }

  Future<bool> savePreferences({
    required bool messages,
    required bool invites,
  }) =>
      api.savePreferences(messages: messages, invites: invites);

  static String get platformName {
    if (Platform.isWindows) return 'windows';
    if (Platform.isLinux) return 'linux';
    return 'desktop';
  }
}
