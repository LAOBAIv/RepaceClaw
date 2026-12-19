import 'package:shared_preferences/shared_preferences.dart';

/// 记住「当前设备」：只存 device_id，下次进会话直接用它。
/// 不缓存设备信息本身——设备状态必须每次从 `GET /api/v1/devices` 取。
class DevicePrefs {
  static const String _key = 'selected_device_id';

  Future<String?> load() async {
    final prefs = await SharedPreferences.getInstance();
    final value = prefs.getString(_key);
    if (value == null || value.isEmpty) {
      return null;
    }
    return value;
  }

  Future<void> save(String deviceId) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_key, deviceId);
  }

  Future<void> clear() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_key);
  }
}
