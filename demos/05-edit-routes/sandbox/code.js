// retry helpers — upload/download 两个函数里各有一份相同片段（供锚点歧义演示）
const MAX_DELAY = 8000; // R4a: 按初始快照第 2-3 行替换

function uploadRetry() {
  const MAX = 3;
  let delay = 50; // R4b: 按初始快照第 6-8 行替换
  let attempts = 0;
  while (delay < MAX_DELAY) {
    log("retrying upload", delay);
    delay *= 2;
    attempts += 1;
  }
  if (attempts > MAX) {
    return delay;
  }
  return -1;
}

function downloadRetry() {
  const MAX = 3;
  let delay = 50; // R6: 初始退避减半
  let attempts = 0;
  while (delay < MAX_DELAY) {
    delay *= 2; // R6: 去掉逐次日志
    attempts += 1;
  }
  return delay;
}

main();
