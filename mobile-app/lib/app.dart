import 'package:material_ui/material_ui.dart';

import 'core/api_client.dart';
import 'core/api_config.dart';
import 'core/app_prefs.dart';
import 'core/models.dart';
import 'core/profile_cache.dart';
import 'core/token_store.dart';
import 'pages/conversation_page.dart';
import 'pages/login_page.dart';
import 'theme/app_theme.dart';

/// 应用根：持有登录态（token / 服务器地址）与唯一的 [ApiClient]。
class ControlApp extends StatefulWidget {
  const ControlApp({
    super.key,
    required this.store,
    this.initialToken,
    this.initialBaseUrl,
  });

  final TokenStore store;
  final String? initialToken;
  final String? initialBaseUrl;

  @override
  State<ControlApp> createState() => _ControlAppState();
}

class _ControlAppState extends State<ControlApp> {
  late String? _token = widget.initialToken;
  late String _baseUrl = widget.initialBaseUrl ?? ApiConfig.defaultBaseUrl;
  late ApiClient _client = ApiClient(baseUrl: _baseUrl, token: _token);

  void _handleLoggedIn(LoginResult result, String baseUrl) {
    setState(() {
      _token = result.token;
      _baseUrl = baseUrl;
      _client = ApiClient(baseUrl: baseUrl, token: result.token);
    });
  }

  Future<void> _handleLogout() async {
    final String? token = _token;
    if (token != null && token.isNotEmpty) {
      await AccountProfileCache().clearForToken(token);
    }
    await widget.store.clear();
    AppTextScale.reset();
    if (!mounted) {
      return;
    }
    setState(() {
      _token = null;
      _client = ApiClient(baseUrl: _baseUrl);
    });
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '中控移动端',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.light(),
      builder: (BuildContext context, Widget? child) {
        return ValueListenableBuilder<double>(
          valueListenable: AppTextScale.scale,
          builder: (BuildContext context, double scale, Widget? _) {
            return MediaQuery(
              data: MediaQuery.of(context)
                  .copyWith(textScaler: TextScaler.linear(scale)),
              child: child ?? const SizedBox.shrink(),
            );
          },
        );
      },
      home: _token == null
          ? LoginPage(
              store: widget.store,
              initialBaseUrl: _baseUrl,
              onLoggedIn: _handleLoggedIn,
            )
          : ConversationPage(
              key: ValueKey<String>(_token!),
              client: _client,
              onLogout: _handleLogout,
            ),
    );
  }
}
