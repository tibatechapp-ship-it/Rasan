import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../core/auth/auth_service.dart';
import '../push/notification_preferences.dart';
import '../theme/theme_controller.dart';

/// شاشة الإعدادات.
class SettingsScreen extends StatelessWidget {
  const SettingsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = context.watch<ThemeController>();
    final notifPrefs = context.watch<NotificationPreferences>();

    return Scaffold(
      appBar: AppBar(title: const Text('الإعدادات')),
      body: ListView(
        children: [
          const _SectionHeader('المظهر'),
          RadioGroup<ThemeMode>(
            groupValue: theme.mode,
            onChanged: (mode) {
              if (mode != null) {
                context.read<ThemeController>().setMode(mode);
              }
            },
            child: const Column(
              children: [
                RadioListTile<ThemeMode>(
                  value: ThemeMode.light,
                  secondary: Icon(Icons.light_mode_outlined),
                  title: Text('فاتح'),
                ),
                RadioListTile<ThemeMode>(
                  value: ThemeMode.dark,
                  secondary: Icon(Icons.dark_mode_outlined),
                  title: Text('داكن (وضع ليلي)'),
                ),
                RadioListTile<ThemeMode>(
                  value: ThemeMode.system,
                  secondary: Icon(Icons.settings_brightness_outlined),
                  title: Text('حسب النظام'),
                ),
              ],
            ),
          ),
          const Divider(height: 32),
          const _SectionHeader('الإشعارات'),
          SwitchListTile(
            secondary: const Icon(Icons.chat_bubble_outline),
            title: const Text('إشعارات الرسائل الجديدة'),
            subtitle: const Text('تنبيه فقط — بدون محتوى الرسالة'),
            value: notifPrefs.messagesEnabled,
            onChanged: notifPrefs.loaded
                ? (v) => context.read<NotificationPreferences>().setMessages(v)
                : null,
          ),
          SwitchListTile(
            secondary: const Icon(Icons.group_add_outlined),
            title: const Text('إشعارات الدعوات إلى المجموعات'),
            subtitle: const Text('عند إضافتك إلى مجموعة جديدة'),
            value: notifPrefs.invitesEnabled,
            onChanged: notifPrefs.loaded
                ? (v) => context.read<NotificationPreferences>().setInvites(v)
                : null,
          ),
          SwitchListTile(
            secondary: const Icon(Icons.emergency_outlined),
            title: const Text('إشعارات إنذارات الطوارئ'),
            subtitle: const Text(
              'تنبيه صوتي مهم عند إطلاق إنذار في مجموعة/قناة — يُنصح بإبقائه مفعّلاً',
            ),
            value: notifPrefs.emergenciesEnabled,
            onChanged: notifPrefs.loaded
                ? (v) => context.read<NotificationPreferences>().setEmergencies(v)
                : null,
          ),
          const Divider(height: 32),
          const _SectionHeader('الحساب والخصوصية'),
          ListTile(
            leading: const Icon(Icons.delete_forever_outlined, color: Colors.red),
            title: const Text('حذف الحساب نهائياً'),
            subtitle: const Text(
              'حذف الحساب وبياناته من خوادم رسن. لا يمكن التراجع عن هذا الإجراء.',
            ),
            onTap: context.watch<AuthController>().busy
                ? null
                : () => _confirmAccountDeletion(context),
          ),
          const Padding(
            padding: EdgeInsets.fromLTRB(16, 4, 16, 16),
            child: Text(
              'يُحذف محتوى الرسائل التي أرسلتها ومرفقاتك وقصصك ومفاتيحك وجلساتك. '
              'تبقى رسائل المشاركين الآخرين في المحادثات المشتركة.',
              style: TextStyle(fontSize: 12),
            ),
          ),
          const Divider(height: 24),
          const Padding(
            padding: EdgeInsets.all(16),
            child: Text(
              'رسن — إعدادات الخصوصية والإشعارات.',
              style: TextStyle(fontSize: 12),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _confirmAccountDeletion(BuildContext context) async {
    final passwordController = TextEditingController();
    final password = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('تأكيد حذف الحساب'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              'أدخل كلمة مرور الحساب لإعادة التحقق من هويتك. '
              'سيُحذف الحساب نهائياً ولا يمكن استعادته.',
            ),
            const SizedBox(height: 16),
            TextField(
              controller: passwordController,
              obscureText: true,
              autofocus: true,
              decoration: const InputDecoration(
                labelText: 'كلمة المرور',
                border: OutlineInputBorder(),
              ),
              onSubmitted: (_) => Navigator.pop(
                dialogContext,
                passwordController.text,
              ),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(dialogContext).colorScheme.error,
            ),
            onPressed: () => Navigator.pop(
              dialogContext,
              passwordController.text,
            ),
            child: const Text('حذف الحساب'),
          ),
        ],
      ),
    );

    if (password == null) {
      passwordController.dispose();
      return;
    }
    if (password.isEmpty) {
      passwordController.dispose();
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('أدخل كلمة المرور للمتابعة.')),
        );
      }
      return;
    }

    final cleanupFailures = await context.read<AuthController>().deleteAccount(password);
    passwordController.dispose();
    if (!context.mounted) return;

    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          cleanupFailures == null
              ? 'تعذر حذف الحساب. تحقق من كلمة المرور والاتصال ثم حاول مجدداً.'
              : cleanupFailures > 0
                  ? 'حُذف الحساب، لكن تعذر حذف $cleanupFailures ملف مرفق. يلزم تدخل الدعم.'
                  : 'تم حذف الحساب وبياناته من الخادم.',
        ),
      ),
    );
  }
}

class _SectionHeader extends StatelessWidget {
  const _SectionHeader(this.title);

  final String title;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
      child: Text(
        title,
        style: TextStyle(
          fontSize: 13,
          fontWeight: FontWeight.w700,
          color: Theme.of(context).colorScheme.primary,
        ),
      ),
    );
  }
}
