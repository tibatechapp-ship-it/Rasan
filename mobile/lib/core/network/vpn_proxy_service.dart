import 'dart:io';
import 'package:flutter/services.dart';
import '../../config.dart';

class RasanHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(context);
    client.findProxy = (Uri uri) {
      if (!Config.vpnProxyEnabled) return 'DIRECT';
      if (_isLocalAddress(uri.host)) return 'DIRECT';
      return 'PROXY ${Config.proxyHost}:${Config.proxyPort}; DIRECT';
    };
    return client;
  }

  bool _isLocalAddress(String host) {
    return host == 'localhost' ||
        host == '127.0.0.1' ||
        host.startsWith('192.168.') ||
        host.startsWith('10.') ||
        host.startsWith('172.16.');
  }
}

class VpnTunnelManager {
  static const _androidChannel = MethodChannel('com.rasan.app/vpn');
  static Process? _desktopTunnelProcess;

  static Future<void> startTunnel({required String configPath}) async {
    Config.vpnProxyEnabled = true;
    if (Platform.isAndroid) {
      try {
        await _androidChannel.invokeMethod('startVpn', {'configPath': configPath});
      } catch (_) {}
    } else if (Platform.isWindows || Platform.isLinux) {
      final exe = Platform.isWindows ? 'sing-box.exe' : './sing-box';
      _desktopTunnelProcess = await Process.start(exe, ['run', '-c', configPath]);
    }
  }

  static Future<void> stopTunnel() async {
    Config.vpnProxyEnabled = false;
    if (Platform.isAndroid) {
      try {
        await _androidChannel.invokeMethod('stopVpn');
      } catch (_) {}
    } else {
      _desktopTunnelProcess?.kill();
      _desktopTunnelProcess = null;
    }
  }
}
