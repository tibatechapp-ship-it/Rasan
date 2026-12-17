import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../config.dart';
import '../core/auth/auth_service.dart';
import '../theme/theme_controller.dart';
import 'mesh_call_screen.dart';
import 'settings_screen.dart';

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  @override
  Widget build(BuildContext context) {
    final theme = context.watch<ThemeController>();
    final auth = context.watch<AuthController>();
    final colors = Theme.of(context).colorScheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('رسن'),
        actions: [
          IconButton(
            tooltip: 'الشبكة والـ VPN',
            icon: Icon(
              Config.vpnProxyEnabled ? Icons.vpn_lock : Icons.vpn_lock_outlined,
              color: Config.vpnProxyEnabled ? Colors.green : null,
            ),
            onPressed: () => _showNetworkDialog(context),
          ),
          IconButton(
            tooltip: 'الإعدادات',
            icon: const Icon(Icons.settings_outlined),
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => const SettingsScreen()),
            ),
          ),
          IconButton(
            tooltip: 'تسجيل الخروج',
            icon: const Icon(Icons.logout_outlined),
            onPressed: auth.busy ? null : () => _confirmLogout(context),
          ),
        ],
      ),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.lock_outline, size: 64, color: colors.primary),
              const SizedBox(height: 16),
              Text(
                'دردشة مشفّرة نهاية-ل-نهاية',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 8),
              if (auth.username != null) ...[
                Text(
                  'مرحباً ${auth.username}',
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                        color: colors.primary,
                        fontWeight: FontWeight.w600,
                      ),
                ),
                const SizedBox(height: 8),
              ],
              Text(
                'وضع المظهر الحالي: ${_modeLabel(theme.mode)}',
                style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
              ),
              const SizedBox(height: 24),
              FilledButton.icon(
                icon: const Icon(Icons.wifi_tethering),
                label: const Text('دردشة ومكالمات Wi-Fi Mesh (بدون نت)'),
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute(
                    builder: (_) => MeshCallScreen(
                      userName: auth.username ?? 'مستخدم رسن',
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                icon: const Icon(Icons.vpn_lock_outlined),
                label: Text(
                  Config.vpnProxyEnabled
                      ? 'VPN البروكسي: مفعّل (${Config.proxyPort})'
                      : 'إعدادات الخادم والـ VPN',
                ),
                onPressed: () => _showNetworkDialog(context),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                icon: const Icon(Icons.settings_outlined),
                label: const Text('الإعدادات'),
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute(builder: (_) => const SettingsScreen()),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _showNetworkDialog(BuildContext context) async {
    final apiCtrl = TextEditingController(text: Config.apiBase);
    final proxyCtrl = TextEditingController(text: '${Config.proxyHost}:${Config.proxyPort}');
    bool vpnOn = Config.vpnProxyEnabled;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: const Text('إعدادات الخادم والـ VPN'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: apiCtrl,
                decoration: const InputDecoration(
                  labelText: 'عنوان خادم رسن',
                  hintText: 'https://your-server.com',
                ),
              ),
              const SizedBox(height: 12),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('تفعيل نفق VPN / Proxy'),
                value: vpnOn,
                onChanged: (v) => setDialogState(() => vpnOn = v),
              ),
              TextField(
                controller: proxyCtrl,
                decoration: const InputDecoration(
                  labelText: 'البروكسي المحلي (sing-box / WireGuard)',
                  hintText: '127.0.0.1:10808',
                ),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('إلغاء'),
            ),
            FilledButton(
              onPressed: () {
                Config.apiBase = apiCtrl.text.trim();
                Config.vpnProxyEnabled = vpnOn;
                final parts = proxyCtrl.text.trim().split(':');
                if (parts.length == 2) {
                  Config.proxyHost = parts[0];
                  Config.proxyPort = int.tryParse(parts[1]) ?? 10808;
                }
                setState(() {});
                Navigator.pop(ctx);
              },
              child: const Text('حفظ'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _confirmLogout(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('تسجيل الخروج'),
        content: const Text(
          'سيتم إيقاف إشعارات هذا الجهاز ومسح جلسة الدخول. متابعة؟',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('خروج'),
          ),
        ],
      ),
    );
    if (confirmed == true && context.mounted) {
      await context.read<AuthController>().logout();
    }
  }

  static String _modeLabel(ThemeMode mode) {
    switch (mode) {
      case ThemeMode.light:
        return 'فاتح';
      case ThemeMode.dark:
        return 'داكن';
      case ThemeMode.system:
        return 'حسب النظام';
    }
  }
}
