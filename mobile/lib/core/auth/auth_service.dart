import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import '../../config.dart';
import '../../push/push_service.dart';

/// نتيجة محاولة تسجيل الدخول.
class AuthResult {
  const AuthResult.ok(this.username)
      : error = null,
        token = null;

  const AuthResult.failure(this.error)
      : username = null,
        token = null;

  final String? username;
  final String? token;
  final String? error;

  bool get ok => error == null;
}

/// خدمة الجلسة (تسجيل الدخول/الخروج/استعادة الجلسة).
class AuthService {
  AuthService({http.Client? client, FlutterSecureStorage? storage})
      : _client = client ?? http.Client(),
        _storage = storage ?? const FlutterSecureStorage();

  static const _jwtKey = 'rasan_jwt';
  static const _usernameKey = 'rasan_username';

  final http.Client _client;
  final FlutterSecureStorage _storage;

  String? _jwt;
  String? _username;

  String? get jwt => _jwt;
  String? get username => _username;
  bool get hasSession => _jwt != null;

  Future<bool> restoreSession() async {
    try {
      _jwt = await _storage.read(key: _jwtKey);
      _username = await _storage.read(key: _usernameKey);
    } catch (e) {
      debugPrint('[auth] restore failed: $e');
      _jwt = null;
      _username = null;
    }
    if (_jwt != null) {
      await PushService.instance.setAuthToken(_jwt);
    }
    return _jwt != null;
  }

  Future<AuthResult> login(String username, String password) async {
    final u = username.trim();
    try {
      final res = await _client.post(
        Uri.parse('${Config.apiBase}/api/auth/login'),
        headers: const {'Content-Type': 'application/json'},
        body: jsonEncode({'username': u, 'password': password}),
      );
      if (res.statusCode != 200) {
        return AuthResult.failure(
          res.statusCode == 401
              ? 'بيانات الدخول غير صحيحة'
              : 'تعذر تسجيل الدخول (رمز ${res.statusCode})',
        );
      }
      final body = jsonDecode(res.body) as Map<String, dynamic>;
      final token = body['token'] as String?;
      final user = body['user'] as Map<String, dynamic>?;
      if (token == null || token.isEmpty) {
        return const AuthResult.failure('استجابة غير صالحة من الخادم');
      }
      _jwt = token;
      _username = (user?['username'] as String?) ?? u;
      await _storage.write(key: _jwtKey, value: token);
      await _storage.write(key: _usernameKey, value: _username!);
      await PushService.instance.setAuthToken(token);
      return AuthResult.ok(_username!);
    } on TimeoutException {
      return const AuthResult.failure('انتهت مهلة الاتصال بالخادم');
    } catch (e) {
      debugPrint('[auth] login failed: $e');
      return const AuthResult.failure('تعذر الوصول إلى الخادم — تحقق من الاتصال');
    }
  }

  /// Permanently deletes the authenticated account after password re-entry.
  /// The server removes the account's server-side records and invalidates its
  /// sessions. Local credentials are cleared only after a successful response.
  Future<int?> deleteAccount(String password) async {
    final token = _jwt;
    if (token == null || password.isEmpty) return null;

    try {
      final response = await _client.post(
        Uri.parse('${Config.apiBase}/api/account/wipe'),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $token',
        },
        body: jsonEncode({'password': password}),
      );
      if (response.statusCode != 200) return null;

      final body = jsonDecode(response.body) as Map<String, dynamic>;
      final cleanupFailures = body['file_cleanup_failures'] is int
          ? body['file_cleanup_failures'] as int
          : 0;

      // The server already deleted the device-token association by cascade.
      // Do not call unregister after deletion: the account no longer exists.
      _jwt = null;
      _username = null;
      await PushService.instance.setAuthToken(null);
      try {
        await _storage.delete(key: _jwtKey);
        await _storage.delete(key: _usernameKey);
      } catch (e) {
        // Memory auth is still cleared; report local secure-storage failure.
        debugPrint('[auth] local credential cleanup failed after server deletion: $e');
      }
      return cleanupFailures;
    } catch (e) {
      debugPrint('[auth] account deletion request failed: $e');
      return null;
    }
  }

  Future<void> logout() async {
    final fcm = PushService.instance.token;
    if (fcm != null) {
      try {
        await PushService.instance.api.unregisterToken(fcm);
      } catch (e) {
        debugPrint('[auth] push unregister failed (ignored): $e');
      }
    }
    await PushService.instance.setAuthToken(null);
    _jwt = null;
    _username = null;
    await _storage.delete(key: _jwtKey);
    await _storage.delete(key: _usernameKey);
  }

  void dispose() => _client.close();
}

class AuthController extends ChangeNotifier {
  AuthController({AuthService? service}) : _service = service ?? AuthService();

  final AuthService _service;

  bool _restoring = true;
  bool _busy = false;

  bool get restoring => _restoring;
  bool get busy => _busy;
  bool get isAuthenticated => _service.hasSession;
  String? get username => _service.username;

  Future<void> restore() async {
    await _service.restoreSession();
    _restoring = false;
    notifyListeners();
  }

  Future<AuthResult> login(String username, String password) async {
    _busy = true;
    notifyListeners();
    try {
      return await _service.login(username, password);
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  Future<int?> deleteAccount(String password) async {
    _busy = true;
    notifyListeners();
    try {
      return await _service.deleteAccount(password);
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  Future<void> logout() async {
    _busy = true;
    notifyListeners();
    try {
      await _service.logout();
    } finally {
      _busy = false;
      notifyListeners();
    }
  }
}
