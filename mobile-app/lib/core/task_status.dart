/// 服务端 `status` → 界面上的中文状态。
String taskStatusLabel(String raw) {
  switch (raw) {
    case 'running':
    case 'submitted':
      return '进行中';
    case 'completed':
    case 'done':
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '失败';
    case 'canceled':
    case 'cancelled':
      return '已取消';
    default:
      return raw;
  }
}

/// 任务行右侧的状态点颜色语义（ok / error / 其它）。
String taskStatusTone(String raw) {
  switch (raw) {
    case 'completed':
    case 'done':
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'error';
    default:
      return 'idle';
  }
}
