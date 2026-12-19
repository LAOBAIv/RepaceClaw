/// 全局常量。
class ApiConfig {
  /// 契约里的服务地址，登录页允许临时改成局域网地址（真机调试常用）。
  static const String defaultBaseUrl = 'https://agent.repaceclaw.com';

  /// 契约里的演示账号，只是输入框的占位提示，不预填密码。
  static const String demoAccountHint = 'admin / admin';

  /// 设备列表自动刷新间隔。
  static const Duration devicesRefreshInterval = Duration(seconds: 10);

  /// 网络超时：统一放这里，页面里不写死数字。
  static const Duration connectTimeout = Duration(seconds: 12);
  static const Duration sendTimeout = Duration(seconds: 12);
  static const Duration receiveTimeout = Duration(seconds: 30);

  /// 事件流（SSE）是长连接，单独给一个更长的接收超时。
  static const Duration streamReceiveTimeout = Duration(minutes: 10);
}
