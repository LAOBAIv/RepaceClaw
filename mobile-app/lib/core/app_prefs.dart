import 'package:material_ui/material_ui.dart';

/// 全局字号偏好：字号选择持久化到 `GET/PUT /api/v1/prefs` 的 `font_size`，
/// 这里只负责把服务端值映射为真实渲染缩放，不改任何颜色。
class AppTextScale {
  static const Map<String, double> factors = <String, double>{
    'small': 0.9,
    'medium': 1.0,
    'large': 1.12,
  };

  static final ValueNotifier<double> scale = ValueNotifier<double>(1.0);

  static String normalize(String? value) {
    return value == 'small' || value == 'large' ? value! : 'medium';
  }

  static double factorFor(String? value) => factors[normalize(value)]!;

  static void apply(String? fontSize) {
    scale.value = factorFor(fontSize);
  }

  static void reset() {
    scale.value = 1.0;
  }
}