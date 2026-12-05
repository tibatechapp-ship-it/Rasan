import 'dart:async';
import 'dart:io' show HttpOverrides, Platform;

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import 'config.dart';
import 'core/auth/auth_service.dart';
import 'core/auth/session_guard.dart';
import 'core/network/vpn_proxy_service.dart';
import 'push/notification_preferences.dart';
import 'push/push_service.dart';
import 'screens/auth_gate.dart';
import 'theme/app_theme.dart';
import 'theme/theme_controller.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Release must never start with a localhost, cleartext, or missing API URL.
  Config.validateReleaseConfiguration();
  HttpOverrides.global = RasanHttpOverrides();

  final themeController = ThemeController();
  await themeController.load();

  if (Platform.isAndroid || Platform.isIOS) {
    await PushService.instance.initialize();
  }

  final notificationPreferences = NotificationPreferences();
  unawaited(notificationPreferences.load());

  final authController = AuthController();
  SessionGuard.instance.attach(authController.logout);
  await authController.restore();

  runApp(
    RasanApp(
      themeController: themeController,
      notificationPreferences: notificationPreferences,
      authController: authController,
    ),
  );
}

class RasanApp extends StatelessWidget {
  const RasanApp({
    super.key,
    required this.themeController,
    required this.notificationPreferences,
    required this.authController,
  });

  final ThemeController themeController;
  final NotificationPreferences notificationPreferences;
  final AuthController authController;

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<ThemeController>.value(value: themeController),
        ChangeNotifierProvider<NotificationPreferences>.value(
          value: notificationPreferences,
        ),
        ChangeNotifierProvider<AuthController>.value(value: authController),
      ],
      child: Consumer<ThemeController>(
        builder: (context, theme, _) => MaterialApp(
          title: 'رسن',
          debugShowCheckedModeBanner: false,
          theme: AppTheme.light,
          darkTheme: AppTheme.dark,
          themeMode: theme.mode,
          home: const AuthGate(),
        ),
      ),
    );
  }
}
