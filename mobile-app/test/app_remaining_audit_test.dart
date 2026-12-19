import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_app/core/models.dart';
import 'package:mobile_app/theme/app_theme.dart';
import 'package:mobile_app/widgets/device_chip_popover.dart';

void main() {
  testWidgets('设备弹层：最大高度约 60vh，设备列表内部滚动，行高 44', (
    WidgetTester tester,
  ) async {
    final List<DeviceInfo> devices = <DeviceInfo>[
      for (int i = 0; i < 16; i++)
        DeviceInfo(
          deviceId: 'dev-$i',
          displayName: '设备 $i',
          kind: 'pc',
          os: 'windows',
          capabilities: const <String>[],
          status: i.isEven ? 'online' : 'offline',
        ),
    ];
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Scaffold(
          body: Center(
            child: DeviceChipPopover(
              devices: devices,
              selectedId: 'dev-0',
              onSelect: (_) {},
              onSelectDirectChat: () {},
            ),
          ),
        ),
      ),
    );
    await tester.pump();

    final Size popover = tester.getSize(
      find.byKey(const ValueKey<String>('device-popover')),
    );
    expect(popover.height, lessThanOrEqualTo(844 * 0.60 + 0.01));
    expect(find.byKey(const ValueKey<String>('device-popover-list')), findsOneWidget);
    expect(
      tester.getSize(
        find.byKey(const ValueKey<String>('device-row-dev-0')),
      ).height,
      44,
    );
    expect(tester.takeException(), isNull);
  });
}