import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_app/core/api_client.dart';

void main() {
  group('ApiClient.normalizeBaseUrl', () {
    test('补协议、去掉结尾斜杠', () {
      expect(
        ApiClient.normalizeBaseUrl('agent.repaceclaw.com/'),
        'https://agent.repaceclaw.com',
      );
      expect(
        ApiClient.normalizeBaseUrl(' http://192.168.1.10:8000// '),
        'http://192.168.1.10:8000',
      );
    });

    test('空串回到契约默认地址', () {
      expect(
        ApiClient.normalizeBaseUrl('   '),
        'https://agent.repaceclaw.com',
      );
    });

    test('https 原样保留', () {
      expect(
        ApiClient.normalizeBaseUrl('https://agent.repaceclaw.com'),
        'https://agent.repaceclaw.com',
      );
    });
  });
}
