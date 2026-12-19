import 'package:flutter/widgets.dart';

import 'app.dart';
import 'core/token_store.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = TokenStore();
  final token = await store.read();
  final baseUrl = await store.readBaseUrl();
  runApp(ControlApp(store: store, initialToken: token, initialBaseUrl: baseUrl));
}
