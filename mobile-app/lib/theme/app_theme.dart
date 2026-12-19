import 'package:material_ui/material_ui.dart';

/// 四端统一样式基线（APP 口径）的亮色 token。
/// 与 `web-console/src/shared/ui/base.css` 的 `:root` 值保持一致；
/// 暗色见 [AppDarkColors]，侧栏语义尺寸见 [AppSidebarTokens]。
class AppColors {
  const AppColors._();

  static const Color bg = Color(0xFFF5F5F7);
  static const Color surface = Color(0xFFFFFFFF);
  static const Color surfaceSunken = Color(0xFFEFEFF3);
  static const Color text = Color(0xFF111114);
  static const Color text2 = Color(0xFF6B6B73);
  static const Color text3 = Color(0xFF9A9AA3);
  static const Color line = Color(0xFFE7E7EC);
  static const Color accent = Color(0xFF111114);
  static const Color accentFg = Color(0xFFFFFFFF);
  static const Color online = Color(0xFF22C55E);
  static const Color offline = Color(0xFFC7C7CE);
  static const Color ring = Color(0xFFD5D5DC);
  static const Color danger = Color(0xFFD93F3F);

  /// 侧栏/抽屉容器底色（active-row-white v2）：亮色 #F7F8FA，保证白色选中行可见。
  static const Color sidebarBg = Color(0xFFF7F8FA);

  /// 侧栏会话标题（active-row-white v2）：所有行统一常规字重 + 常规色 #3A3A43。
  static const Color sidebarTitle = Color(0xFF3A3A43);

  /// 侧栏语义色：选中会话行为纯白底 #FFFFFF；悬停标题区与图标圆底为 #F1F1F5。
  static const Color rowSelected = Color(0xFFFFFFFF);
  static const Color hover = Color(0xFFF1F1F5);
  static const Color iconBg = Color(0xFFF1F1F5);
  static const Color navIcon = Color(0xFF43434D);
  static const Color pinIcon = Color(0xFF7C7C86);
  static const Color progressTrack = Color(0xFFE3E3E8);

  /// 时间线卡片：中性浅底 + 0.5px 描边（PC 的中性灰卡口径）
  static const Color eventCard = Color(0xFFF7F7FA);
  static const Color eventLine = Color(0xFFEFEFF3);

  /// 时间线左侧圆点：默认中性，只有失败态用 [fail]
  static const Color dot = Color(0xFFC9C9D1);
  static const Color fail = Color(0xFFE5484D);

  /// 面板遮罩：rgba(17,17,20,.20)
  static const Color barrier = Color(0x33111114);
}

/// 暗色基线：与 Web/H5 `html[data-theme="dark"]`（base.css / h5.css）取值一致。
/// 注意：APP 当前运行态只启用浅色主题（见 [ControlApp]），本组 token 先固化为四端
/// 共用基线，控件层迁移到动态取色后再启用 [AppTheme.dark]。
class AppDarkColors {
  const AppDarkColors._();

  static const Color bg = Color(0xFF14141A);
  static const Color surface = Color(0xFF1C1C24);
  static const Color surfaceSunken = Color(0xFF232330);
  static const Color text = Color(0xFFF2F2F5);
  static const Color text2 = Color(0xFFB4B4BF);
  static const Color text3 = Color(0xFF8B8B96);
  static const Color line = Color(0xFF2F2F3A);
  static const Color ring = Color(0xFF3A3A46);
  static const Color accent = Color(0xFFF2F2F5);
  static const Color accentFg = Color(0xFF14141A);
  static const Color online = Color(0xFF22C55E);
  static const Color offline = Color(0xFF5B5B68);
  static const Color danger = Color(0xFFE5484D);
  /// 暗色侧栏容器沿用 #1C1C24；选中行 #30303C。
  static const Color sidebarBg = Color(0xFF1C1C24);
  static const Color sidebarTitle = Color(0xFFC9C9D2);
  static const Color rowSelected = Color(0xFF30303C);
  static const Color hover = Color(0xFF2D2D38);
  static const Color iconBg = Color(0xFF232330);
  static const Color navIcon = Color(0xFFD6D6DF);
  static const Color pinIcon = Color(0xFFA9A9B5);
  static const Color progressTrack = Color(0xFF2F2F3A);
  static const Color barrier = Color(0x66000000);
}

/// 侧栏（左抽屉）语义 token：移动端最终验收值（390×844，v25 + 侧栏排查修复合并口径）。
class AppSidebarTokens {
  const AppSidebarTokens._();

  /// 抽屉宽度 = 屏宽 * 0.84（390 → 327.6dp，375 → 315dp，430 → 361.2dp）。
  static const double widthFactor = 0.84;

  // 头部
  static const double headerTopPad = 8;
  static const double headerHeight = 48;
  static const double logoToSearchGap = 8;
  static const double logoFontSize = 17.5;
  static const double logoLineHeight = 1.2;
  static const double logoLetterSpacing = -0.3;
  static const double searchButton = 40;
  static const double searchIcon = 22;
  static const TextStyle logoStyle = TextStyle(
    fontSize: logoFontSize,
    height: logoLineHeight,
    fontWeight: FontWeight.w600,
    letterSpacing: logoLetterSpacing,
    color: AppColors.text,
  );

  // 列表与入口
  static const double listPadX = 10;
  static const double listPadTop = 8;
  static const double listPadBottom = 8;
  static const double navHeight = 36;
  static const double navGap = 2;
  static const double navPadH = 10;
  static const double navIconSize = 18;
  static const double navIconGap = 11;
  static const double navRadius = 10;
  static const double navFontSize = 14.5;
  static const double navToPinGap = 4;
  static const double entrySectionBottomPadding = 6;
  static const double entryDividerWidth = 0.5;

  /// 入口区最后一行底到「随手问」顶的合成间距 = 6 + 0.5 + 4 = 10.5dp。
  static const double entryToPinGap =
      entrySectionBottomPadding + entryDividerWidth + navToPinGap;
  static const TextStyle navStyle = TextStyle(
    fontSize: navFontSize,
    height: 1.4,
    color: AppColors.text,
  );

  // 「随手问」置顶入口
  static const double pinHeight = 54;
  static const double pinPadH = 10;
  static const double pinIconSlot = 18;
  static const double pinIconSize = 17;
  static const double pinIconGap = 10;
  static const TextStyle pinTitleStyle = TextStyle(
    fontSize: 14.5,
    height: 1.4,
    fontWeight: FontWeight.w400,
    color: AppColors.text,
  );

  // 分组标题（12/1.25/500，15dp 行盒 + 上 2 + 下 1 = 总高 18dp）
  static const double groupPadH = 12;
  static const double groupPadTop = 2;
  static const double groupPadBottom = 1;
  static const double groupFontSize = 12;
  static const double groupLineHeight = 1.25;
  static const double groupLetterSpacing = 0.48;
  static const TextStyle groupLabelStyle = TextStyle(
    fontSize: groupFontSize,
    height: groupLineHeight,
    fontWeight: FontWeight.w500,
    letterSpacing: groupLetterSpacing,
    color: AppColors.text2,
  );

  // 会话行
  static const double rowHeight = 48;
  static const double rowPadLeft = 8;
  static const double rowPadRight = 8;
  static const double childIndent = 12;
  static const double rowRadius = 16; // 会话行圆角（选中行白底同样使用 16）
  static const double rowTitleRadius = 12;
  static const double titleFontSize = 16.5;
  static const double titleLineHeight = 1.3;
  static const FontWeight titleRegularWeight = FontWeight.w500;
  static const Color titleRegularColor = AppColors.sidebarTitle;
  static const Color titleRegularDarkColor = AppDarkColors.sidebarTitle;
  static const Color sidebarBgColor = AppColors.sidebarBg;
  static const Color sidebarBgDarkColor = AppDarkColors.sidebarBg;
  static const Color rowSelectedColor = AppColors.rowSelected;
  static const Color rowSelectedDarkColor = AppDarkColors.rowSelected;
  static const double leadingSlot = 40;
  static const double iconCircle = 30;
  static const double iconGlyph = 18;
  static const double chevronBadge = 14;
  static const double chevronIcon = 12;
  static const double trailingHit = 40;
  static const double trailingIcon = 16;
  static const double runningDot = 12;
  static const double runningStroke = 1.6;

  /// 会话行标题样式（active-row-white v2）：所有行统一 w500 + 常规色，
  /// 无加粗、无激活色、无描边；选中态仅由行底色表达。字号/行高/间距不变。
  static TextStyle rowTitleStyle({bool dark = false}) {
    return TextStyle(
      fontSize: titleFontSize,
      height: titleLineHeight,
      fontWeight: titleRegularWeight,
      color: dark ? titleRegularDarkColor : titleRegularColor,
    );
  }

  // 四端统一：会话行仅选中行有底色、无左条/边框/阴影；以下为兼容 token。
  static const Color rowCardColor = AppColors.rowSelected;
  static const Color rowHoverColor = AppColors.hover;
  static const Color rowIconBg = AppColors.iconBg;
  static const BoxShadow rowCardShadow = BoxShadow(
    color: Color(0x14000000),
    blurRadius: 8,
    offset: Offset(0, 2),
  );

  // 抽屉自身：右侧圆角与左投影
  static const double drawerRadius = AppRadius.card;
  static const BoxShadow drawerShadow = BoxShadow(
    color: Color(0x2E111114),
    blurRadius: 40,
    offset: Offset(12, 0),
  );

  // 分割线
  static const double divider = 0.5;
}

class AppRadius {
  const AppRadius._();

  static const double card = 20;
  static const double sheet = 22;
  static const double row = 14;
  static const double tile = 9;
  static const double input = 28;
  static const double pill = 999;
  static const double nav = 10;
  static const double sessionRow = 16;
}

class AppGap {
  const AppGap._();

  static const double x1 = 4;
  static const double x2 = 8;
  static const double x3 = 12;
  static const double x4 = 16;
  static const double x5 = 20;
  static const double x6 = 24;
}

/// H5 规格 v2 的字号阶梯，行高统一 1.4。
class AppText {
  const AppText._();

  /// 含拉丁字符的文本走拉丁主字体：中文字体（SimHei / 思源黑）里的空格和 `·`
  /// 是全身宽，会把「Windows · 在线」「技能 · 连接器」这种串撑开。
  /// 拉丁族只出西文，中文逐字回退到 [fallback]，真机上缺 'Arial' 时落到系统默认。
  /// 注意：fallback 里不要写 'Segoe UI' / 'Roboto'。测试引擎把 'Roboto' 解析成一个
  /// 声称覆盖却不含中文字形的字体，个别汉字（如「金」）会被画成方框。
  static const String latinFamily = 'Arial';
  static const List<String> latinFallback = <String>[
    'SimHei',
    'Microsoft YaHei',
    'Noto Sans CJK SC',
  ];

  /// 给含英文 / 数字 / `·` 的样式补上拉丁主族，并清掉字距。
  static TextStyle mixed(TextStyle base) => base.copyWith(
    fontFamily: latinFamily,
    fontFamilyFallback: latinFallback,
    letterSpacing: 0,
  );

  /// 时间线正文（JSON / stdout / 摘要）走系统等宽族。
  /// 等宽族普遍没有中文字形，必须显式给回退链，否则「无结果回传」这类中文会变方块。
  static const String monoFamily = 'monospace';

  static TextStyle mono(TextStyle base) => base.copyWith(
    fontFamily: monoFamily,
    fontFamilyFallback: latinFallback,
    letterSpacing: 0,
  );

  /// 大标题 26/600
  static const TextStyle t26 = TextStyle(
    fontSize: 26,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );
  static const TextStyle t22 = TextStyle(
    fontSize: 22,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );

  /// 当前账号名 16.5/600
  static const TextStyle t165 = TextStyle(
    fontSize: 16.5,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );

  /// 页标题 16/600
  static const TextStyle t16 = TextStyle(
    fontSize: 16,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );

  /// 品牌名 15.5/600
  static const TextStyle t155 = TextStyle(
    fontSize: 15.5,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );

  static const TextStyle t17 = TextStyle(
    fontSize: 17,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );
  static const TextStyle t15 = TextStyle(
    fontSize: 15,
    height: 1.4,
    color: AppColors.text,
  );
  static const TextStyle t15s = TextStyle(
    fontSize: 15,
    height: 1.4,
    fontWeight: FontWeight.w600,
    color: AppColors.text,
  );
  static const TextStyle t15m = TextStyle(
    fontSize: 15,
    height: 1.4,
    fontWeight: FontWeight.w500,
    color: AppColors.text,
  );

  /// 行标题 14.5/500
  static const TextStyle t145m = TextStyle(
    fontSize: 14.5,
    height: 1.4,
    fontWeight: FontWeight.w500,
    color: AppColors.text,
  );

  /// 正文 14.5/400
  static const TextStyle t145 = TextStyle(
    fontSize: 14.5,
    height: 1.4,
    color: AppColors.text,
  );

  /// 账号 · 组织 13.5/400
  static const TextStyle t135 = TextStyle(
    fontSize: 13.5,
    height: 1.4,
    color: AppColors.text3,
  );

  static const TextStyle t13 = TextStyle(
    fontSize: 13,
    height: 1.4,
    color: AppColors.text2,
  );

  /// 分组标签 / 角标 12/500
  static const TextStyle t12 = TextStyle(
    fontSize: 12,
    height: 1.4,
    fontWeight: FontWeight.w500,
    letterSpacing: 0.48,
    color: AppColors.text2,
  );

  static const TextStyle t115 = TextStyle(
    fontSize: 11.5,
    height: 1.4,
    fontWeight: FontWeight.w500,
    color: AppColors.text2,
  );

  static const TextStyle t11 = TextStyle(
    fontSize: 11,
    height: 1.4,
    color: AppColors.text2,
  );
}

class AppTheme {
  const AppTheme._();

  /// 圆角统一由 [AppRadius] 决定，避免各页面自己写数字。
  ///
  /// [fontFamily] 只给 widget 测试用：flutter_tester 默认字体没有中文字形，
  /// 需要显式指定一个已加载的字体族，真机上走系统字体。
  static ThemeData light({String? fontFamily}) {
    const ColorScheme scheme = ColorScheme.light(
      primary: AppColors.accent,
      onPrimary: AppColors.accentFg,
      secondary: AppColors.accent,
      onSecondary: AppColors.accentFg,
      surface: AppColors.surface,
      onSurface: AppColors.text,
      surfaceContainerHighest: AppColors.surfaceSunken,
      onSurfaceVariant: AppColors.text2,
      outline: AppColors.line,
      outlineVariant: AppColors.line,
      error: AppColors.danger,
      onError: Colors.white,
    );
    final ThemeData base = ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      fontFamily: fontFamily,
      scaffoldBackgroundColor: AppColors.bg,
      splashFactory: InkSparkle.splashFactory,
    );
    return base.copyWith(
      textTheme: base.textTheme.copyWith(
        headlineSmall: AppText.t22.apply(fontFamily: fontFamily),
        titleLarge: AppText.t17.apply(fontFamily: fontFamily),
        titleMedium: AppText.t15s.apply(fontFamily: fontFamily),
        bodyLarge: AppText.t15.apply(fontFamily: fontFamily),
        bodyMedium: AppText.t13.apply(fontFamily: fontFamily),
        bodySmall: AppText.t11.apply(fontFamily: fontFamily),
        labelLarge: AppText.t15s.apply(fontFamily: fontFamily),
        labelMedium: AppText.t13.apply(fontFamily: fontFamily),
        labelSmall: AppText.t11.apply(fontFamily: fontFamily),
      ),
      dividerTheme: const DividerThemeData(
        color: AppColors.line,
        thickness: 1,
        space: 1,
      ),
      appBarTheme: AppBarTheme(
        backgroundColor: AppColors.bg,
        surfaceTintColor: Colors.transparent,
        foregroundColor: AppColors.text,
        elevation: 0,
        centerTitle: true,
        titleTextStyle: AppText.t16.apply(fontFamily: fontFamily),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: AppColors.accent,
          foregroundColor: AppColors.accentFg,
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.row),
          ),
          textStyle: AppText.t15s,
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: AppColors.text,
          minimumSize: const Size(0, 44),
          side: const BorderSide(color: AppColors.line),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.row),
          ),
          textStyle: AppText.t15s,
        ),
      ),
      snackBarTheme: const SnackBarThemeData(
        backgroundColor: AppColors.text,
        contentTextStyle: TextStyle(color: Colors.white, fontSize: 13),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }

  /// 暗色基线（数值与 Web/H5 `html[data-theme="dark"]` 对齐）。
  /// 当前 APP 运行态仍固定浅色，本方法用于固化/校验四端暗色 token；控件层尚未全量
  /// 迁移到动态取色，因此 [ControlApp] 暂不切换 darkTheme。
  static ThemeData dark({String? fontFamily}) {
    const ColorScheme scheme = ColorScheme.dark(
      primary: AppDarkColors.accent,
      onPrimary: AppDarkColors.accentFg,
      secondary: AppDarkColors.accent,
      onSecondary: AppDarkColors.accentFg,
      surface: AppDarkColors.surface,
      onSurface: AppDarkColors.text,
      surfaceContainerHighest: AppDarkColors.surfaceSunken,
      onSurfaceVariant: AppDarkColors.text2,
      outline: AppDarkColors.line,
      outlineVariant: AppDarkColors.line,
      error: AppDarkColors.danger,
      onError: Colors.white,
    );
    final ThemeData base = ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      colorScheme: scheme,
      fontFamily: fontFamily,
      scaffoldBackgroundColor: AppDarkColors.bg,
      splashFactory: InkSparkle.splashFactory,
    );
    TextStyle darkStyle(TextStyle base, Color color) =>
        base.copyWith(fontFamily: fontFamily, color: color);
    return base.copyWith(
      textTheme: base.textTheme.copyWith(
        headlineSmall: darkStyle(AppText.t22, AppDarkColors.text),
        titleLarge: darkStyle(AppText.t17, AppDarkColors.text),
        titleMedium: darkStyle(AppText.t15s, AppDarkColors.text),
        bodyLarge: darkStyle(AppText.t15, AppDarkColors.text),
        bodyMedium: darkStyle(AppText.t13, AppDarkColors.text2),
        bodySmall: darkStyle(AppText.t11, AppDarkColors.text2),
        labelLarge: darkStyle(AppText.t15s, AppDarkColors.text),
        labelMedium: darkStyle(AppText.t13, AppDarkColors.text2),
        labelSmall: darkStyle(AppText.t11, AppDarkColors.text2),
      ),
      dividerTheme: const DividerThemeData(
        color: AppDarkColors.line,
        thickness: 1,
        space: 1,
      ),
      appBarTheme: AppBarTheme(
        backgroundColor: AppDarkColors.bg,
        surfaceTintColor: Colors.transparent,
        foregroundColor: AppDarkColors.text,
        elevation: 0,
        centerTitle: true,
        titleTextStyle: darkStyle(AppText.t16, AppDarkColors.text),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: Colors.transparent,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: AppDarkColors.accent,
          foregroundColor: AppDarkColors.accentFg,
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.row),
          ),
          textStyle: AppText.t15s,
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: AppDarkColors.text,
          minimumSize: const Size(0, 44),
          side: const BorderSide(color: AppDarkColors.line),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadius.row),
          ),
          textStyle: AppText.t15s,
        ),
      ),
      snackBarTheme: const SnackBarThemeData(
        backgroundColor: AppDarkColors.text,
        contentTextStyle: TextStyle(color: AppDarkColors.bg, fontSize: 13),
        behavior: SnackBarBehavior.floating,
      ),
    );
  }
}
